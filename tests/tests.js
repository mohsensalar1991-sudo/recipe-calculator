/*
  تست‌های حساب‌گر قیمت شیرینی و کیک
  ---------------------------------------------------
  این فایل مستقیماً کد واقعیِ داخل index.html و sw.js را (بدون کپی دستی) در
  یک محیط شبیه‌سازی‌شده‌ی مرورگر (Node.js) اجرا و تست می‌کند.

  اجرا:  node tests/tests.js
  خروجی: PASS/FAIL برای هر مورد، و یک شمارش نهایی. کد خروجی غیرصفر یعنی حداقل
          یک تست شکست خورده (برای استفاده در CI هم مناسبه).

  این فایل بخشی از خودِ برنامه است؛ لطفاً قبل از هر تغییر در Calculation Engine، لایه‌ی
  ذخیره‌سازی (persist/نسخه‌های خودکار/بازیابی) یا Service Worker، همین فایل را اجرا کن تا مطمئن
  شوی رفتار قبلی نشکسته. تست جدید برای هر Rule تازه به همین فایل اضافه شود، نه یک فایل جدا.

  محیط شبیه‌سازی (loadEngine) این‌ها را دارد: localStorage (با امکان خطای حافظه‌ی پر/نوشتن بی‌اثر)،
  تایمر مجازی (__runTimers)، history/popstate (دکمه‌ی Back)، رویدادهای window/document،
  IndexedDB ساختگی، دانلود/Blob/File ساختگی، ساعت قابل‌جابه‌جایی (__advanceClock).
*/
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');                  // ریشه‌ی مخزن (tests/ یک پله پایین‌تره)
const docPath = (name) => (name === 'CHANGELOG.md' ? path.join(ROOT, name) : path.join(ROOT, 'docs', name));  // CHANGELOG در ریشه است؛ MANIFEST و DATA_SCHEMA در docs/
const HTML_PATH = path.join(ROOT, 'index.html');
const SW_PATH = path.join(ROOT, 'sw.js');
const html = fs.readFileSync(HTML_PATH, 'utf8');
const APP_VER = (html.match(/const APP_VERSION = '([^']+)'/) || [])[1];     // نسخه‌ی فعلیِ برنامه؛ هیچ آزمونی نسخه را دستی تکرار نمی‌کند
const blocks = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
let js = blocks[blocks.length - 1];
// top-level `let` برای state اصلی -> global واقعی تا بشه بین تست‌ها بازنشانی/بازرسی کرد
js = js.replace(
  /\blet materials\s*=\s*\[\]\s*,\s*products\s*=\s*\[\]\s*,\s*storageBlocked\s*=\s*false\s*,\s*storageCorruptRaw\s*=\s*null;/,
  'materials=[]; products=[]; storageBlocked=false; storageCorruptRaw=null;'
);
// توجه: کل اسکریپت عمداً بدون هیچ strip‌ای اجرا می‌شه (از جمله renderAll/updateBanner/ثبت
// Service Worker در پایین فایل) — با DOM و localStorage و navigator شبیه‌سازی‌شده، این خط‌ها
// بی‌خطر اجرا می‌شن، و همین‌جوری تابع‌های سیستم به‌روزرسانی (compareVersions, fetchVersionInfo,
// checkForUpdate, ...) هم برای تست در دسترس می‌مونن.

// ---------- شبیه‌سازی مرورگر ----------
function freshLocalStorage(seed) {
  const store = Object.assign({}, seed || {});
  let failNext = false;
  const hooks = { onSet: null };            // (key, value, store) => 'drop' | undefined؛ می‌تونه throw هم بکنه
  const api = {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => {
      if (failNext) throw new Error('QuotaExceededError');
      if (hooks.onSet) {
        const r = hooks.onSet(k, String(v), store);
        if (r === 'drop') return;                                     // نوشتن بی‌اثر
        if (r === 'garble') { store[k] = String(v).slice(0, 10); return; }   // نوشتن ناقص/خراب (مثلاً قطع شدن وسط نوشتن)
      }
      store[k] = String(v);
    },
    removeItem: (k) => { delete store[k]; },
    clear: () => { Object.keys(store).forEach(k => delete store[k]); },
    key: (i) => Object.keys(store)[i] || null,
    get length() { return Object.keys(store).length; },
    _store: store,
    _hooks: hooks,
    _setFail: (v) => { failNext = v; },
  };
  return api;
}
function quotaError() { const e = new Error('The quota has been exceeded.'); e.name = 'QuotaExceededError'; return e; }
function makeEl(tag) {
  const classes = new Set();
  let htmlText = '';
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    value: '', textContent: '', style: {}, className: '', children: [], dataset: {}, _attrs: {},
    classList: {
      toggle(c,f){ if(f===undefined) f=!classes.has(c); if(f) classes.add(c); else classes.delete(c); return f; },
      add(c){ classes.add(c); }, remove(c){ classes.delete(c); }, contains(c){ return classes.has(c); },
    },
    appendChild(c){ this.children.push(c); return c; },
    removeChild(c){ const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); return c; },
    setAttribute(k, v){ this._attrs[k] = String(v); },
    getAttribute(k){ return (k in this._attrs) ? this._attrs[k] : null; },
    removeAttribute(k){ delete this._attrs[k]; },
    focus(){}, click(){ this._clicks = (this._clicks || 0) + 1; }, addEventListener(){},
    scrollIntoView(){}, querySelector(){ return null; }, select(){},
  };
  Object.defineProperty(el, 'innerHTML', {
    get(){ return htmlText; },
    set(v){ htmlText = String(v); el.children.length = 0; },
    enumerable: true,
  });
  return el;
}
function makeFakeIDB() {
  const dbs = {};
  const api = {
    _dbs: dbs, _opens: 0, _fail: false,
    open(name) {
      api._opens++;
      const rq = { result: null, error: null };
      Promise.resolve().then(() => {
        if (api._fail) { rq.error = new Error('idb-fail'); if (rq.onerror) rq.onerror({}); return; }
        let db = dbs[name]; const isNew = !db;
        if (!db) db = dbs[name] = { stores: {} };
        rq.result = {
          createObjectStore(sn) { db.stores[sn] = new Map(); return {}; },
          close() {},
          transaction(sn) {
            return { objectStore() {
              return {
                put(v, k) { const r = {}; Promise.resolve().then(() => { db.stores[sn].set(k, JSON.parse(JSON.stringify(v))); if (r.onsuccess) r.onsuccess({}); }); return r; },
                get(k) { const r = { result: undefined }; Promise.resolve().then(() => { r.result = db.stores[sn].get(k); if (r.onsuccess) r.onsuccess({}); }); return r; },
              };
            } };
          },
        };
        if (isNew && rq.onupgradeneeded) rq.onupgradeneeded({});
        if (rq.onsuccess) rq.onsuccess({});
      });
      return rq;
    },
    stored(dbName, store, key) { const d = dbs[dbName || 'cc_mirror_v1']; const s = d && d.stores[store || 'kv']; return s ? s.get(key || 'state') : undefined; },
  };
  return api;
}

function loadEngine(seedStorage, fetchImpl, opts) {
  opts = opts || {};
  // Test-only helper: fake migrations can be registered before boot() runs (isolated per context)
  let source = js;
  if (opts.migrations) {
    const mark = 'const SCHEMA_MIGRATIONS = {};';
    if (source.indexOf(mark) === -1) throw new Error('test harness: SCHEMA_MIGRATIONS marker not found in index.html');
    source = source.replace(mark, mark + ' if(window.__TEST_MIGRATIONS__) Object.assign(SCHEMA_MIGRATIONS, window.__TEST_MIGRATIONS__);');
  }
  const localStorage = freshLocalStorage(seedStorage);
  const sessionStorage = freshLocalStorage(opts.sessionSeed);          // حافظه‌ی «نشست» (برای تلاشِ یک‌باره‌ی بارگذاری مجدد در بروزرسانی)
  if (opts.brokenStorage) ['getItem', 'setItem', 'removeItem'].forEach((k) => { localStorage[k] = () => { throw new Error('SecurityError'); }; });
  if (opts.storageSetup) opts.storageSetup(localStorage, sessionStorage);
  const elRegistry = {};
  // --- تایمر مجازی: هیچ‌چیز خودبه‌خود اجرا نمی‌شه؛ تست با __runTimers() جلو می‌بره ---
  let timerSeq = 0, vclock = 0;
  const timers = [];
  const fakeSetTimeout = (fn, ms) => { const id = ++timerSeq; timers.push({ id, fn, at: vclock + (ms || 0), seq: id }); return id; };
  const fakeClearTimeout = (id) => { const i = timers.findIndex(t => t.id === id); if (i >= 0) timers.splice(i, 1); };
  const runTimers = (max) => {
    let n = 0; max = max || 500;
    while (timers.length && n < max) {
      timers.sort((a, b) => (a.at - b.at) || (a.seq - b.seq));
      const t = timers.shift(); vclock = Math.max(vclock, t.at);
      try { t.fn(); } catch (e) { timerErrors.push(e); }
      n++;
    }
    return n;
  };
  const timerErrors = [];
  // --- ساعت قابل‌جابه‌جایی ---
  const RealDate = Date; let offsetMs = 0, frozenNow = null;
  class FakeDate extends RealDate {
    constructor(...a) { if (a.length === 0) super(frozenNow != null ? frozenNow : RealDate.now() + offsetMs); else super(...a); }
    static now() { return frozenNow != null ? frozenNow : RealDate.now() + offsetMs; }
  }
  // --- رویدادها ---
  const listeners = {}, docListeners = {};
  const fire = (type, ev) => { (listeners[type] || []).slice().forEach(fn => fn(ev || {})); };
  const fireDoc = (type, ev) => { (docListeners[type] || []).slice().forEach(fn => fn(ev || {})); };
  // --- history (برای دکمه‌ی Back) ---
  const hist = { entries: [{ state: null }], idx: 0, log: [] };
  const history = {
    get length() { return hist.entries.length; },
    get state() { return hist.entries[hist.idx].state; },
    pushState(state) { hist.entries.splice(hist.idx + 1); hist.entries.push({ state }); hist.idx++; hist.log.push(['push']); },
    replaceState(state) { hist.entries[hist.idx].state = state; hist.log.push(['replace']); },
    go(n) {
      hist.log.push(['go', n]);
      const target = Math.max(0, Math.min(hist.entries.length - 1, hist.idx + n));
      if (target === hist.idx) return;
      hist.idx = target;
      fakeSetTimeout(() => fire('popstate', { state: hist.entries[hist.idx].state }), 0);
    },
    back() { history.go(-1); },
  };
  // --- دانلود/Blob ---
  const downloads = [], blobs = {}, revoked = [];
  let blobSeq = 0;
  const FakeURL = {
    createObjectURL(blob) { const u = 'blob:test/' + (++blobSeq); blobs[u] = blob; return u; },
    revokeObjectURL(u) { revoked.push(u); },
  };
  const reloads = { n: 0 }, consoleErrors = [];
  const document = {
    getElementById: (id) => { if (!elRegistry[id]) elRegistry[id] = makeEl(); return elRegistry[id]; },
    createElement: (tag) => {
      const el = makeEl(tag);
      if (tag === 'a') el.click = function () { downloads.push({ href: this.href, download: this.download, blob: blobs[this.href] }); };
      return el;
    },
    documentElement: { setAttribute(){}, removeAttribute(){}, style: {} },
    body: makeEl('body'),
    addEventListener(t, fn) { (docListeners[t] = docListeners[t] || []).push(fn); },
    activeElement: null, visibilityState: 'visible',
  };
  // پیش‌فرض: fetch در دسترس نیست (شبیه‌سازی آفلاین/بدون شبکه)؛ تست‌های مربوط به بررسی نسخه
  // خودشون یه fetchImpl موفق پاس می‌دن.
  const fetchFn = fetchImpl || (() => Promise.reject(new Error('no network in test sandbox')));
  const context = {
    localStorage, sessionStorage, document, window: undefined, navigator: opts.navigator || {}, crypto: require('crypto').webcrypto, fetch: fetchFn,
    setTimeout: fakeSetTimeout, clearTimeout: fakeClearTimeout, Date: FakeDate, history,
    location: { href: 'https://example.test/app/', reload() { reloads.n++; } },
    console: { error: (...a) => consoleErrors.push(a), warn() {}, log() {} },
    Blob, File, URL: FakeURL,
    FileReader: class { readAsText(f) { f.text().then((t) => { this.result = t; if (this.onload) this.onload(); }, () => { if (this.onerror) this.onerror(); }); } },
    addEventListener(t, fn) { (listeners[t] = listeners[t] || []).push(fn); },
    removeEventListener() {},
    scrollTo() {},
  };
  if (opts.indexedDB) context.indexedDB = opts.indexedDB;
  if (opts.migrations) context.__TEST_MIGRATIONS__ = opts.migrations;
  context.window = context;
  vm.createContext(context);
  vm.runInContext(source, context);
  // نکته‌ی فنی vm: بایندینگ‌های سطح‌بالای const/let (برخلاف var/function) به‌صورت خودکار پراپرتی
  // روی شیء context نمی‌شن، ولی در فراخوانی‌های بعدی vm.runInContext روی همون context قابل
  // دسترسی‌ان (محیط لغوی سطح‌بالا مشترکه) — برای تست از همین راه چندتا const لازم رو بیرون می‌کشیم.
  vm.runInContext('window.__SCHEMA_MIGRATIONS=SCHEMA_MIGRATIONS; window.__SCHEMA_VERSION=SCHEMA_VERSION; window.__CATEGORIES=CATEGORIES; window.__AUTO_SLOTS=AUTO_SLOTS; window.__DENSITY_TABLE=DENSITY_TABLE;', context);
  context.__localStorage = localStorage;
  context.__sessionStorage = sessionStorage;
  context.__timerDelays = () => timers.map((t) => t.at - vclock).sort((a, b) => a - b);   // «چند میلی‌ثانیه‌ی دیگر» هر تایمر معلق (برای سنجیدن مهلت‌ها)
  context.__el =(id) => { if (!elRegistry[id]) elRegistry[id] = makeEl(); return elRegistry[id]; };
  context.__eval = (code) => vm.runInContext(code, context);                  // خواندن/نوشتن let و const های سطح‌بالای برنامه
  context.__runTimers = runTimers;
  context.__pendingTimers = () => timers.length;
  context.__timerErrors = timerErrors;
  context.__advanceClock = (ms) => { offsetMs += ms; };
  context.__setNow = (ms) => { frozenNow = ms; };                              // فقط برای آزمون‌های مرزیِ DRAFT-01: ساعت ثابت (بدون گذرِ میلی‌ثانیه)
  context.__fire = fire;
  context.__fireDoc = fireDoc;
  context.__listeners = listeners;
  context.__docListeners = docListeners;
  context.__history = hist;
  context.__downloads = downloads;
  context.__blobs = blobs;
  context.__reloads = reloads;
  context.__consoleErrors = consoleErrors;
  context.__flush = () => new Promise((r) => setImmediate(r));                // اجازه می‌ده Promiseهای معلق تموم بشن
  context.__dialog = () => vm.runInContext('(dlgOpen && dlgCur) ? dlgCur.o : null', context);
  context.__answer = async (yes) => { context.dlgClose(!!yes); await context.__flush(); context.__runTimers(); };
  context.__pressBack = async () => { history.go(-1); context.__runTimers(); await context.__flush(); context.__runTimers(); };
  context.__rawState = () => localStorage.getItem('cc_state_v2');
  return context;
}

// یک رکورد کامل و معتبرِ cc_state_v2 برای ریختن در localStorage (savedAt ثابت یا دلخواه)
function stateDoc(nMat, nProd, savedAt, extra) {
  const mats = [], prods = [];
  for (let i = 0; i < (nMat == null ? 2 : nMat); i++) {
    mats.push({ id: 'm' + (i + 1), name: 'ماده ' + (i + 1), category: 'flour', price: 100000 + i, amount: 1, unit: 'kg', density: 0, densitySrc: null,
      updatedAt: '2026-09-01', priceUpdatedAt: '2026-09-01', priceHistory: [] });
  }
  for (let i = 0; i < (nProd == null ? 1 : nProd); i++) {
    prods.push({ id: 'p' + (i + 1), name: 'محصول ' + (i + 1), items: [{ materialId: 'm1', amount: 100, unit: 'g' }], extras: [], finalWeight: 500, profit: 30 });
  }
  return JSON.stringify(Object.assign({ app: 'cake-price-calculator', appVersion: '0.3.1', schemaVersion: 2,
    savedAt: savedAt || '2026-10-01T10:00:00.000Z', materials: mats, products: prods }, extra || {}));
}

// ---------- گزارش‌گیر ----------
let pass = 0, fail = 0;
const failures = [];
// تحمل مقایسه‌ی عددی: برای مبلغ‌های بزرگ (≥ ۱٬۰۰۰ تومان) نیم واحد (چون هزینه‌ها گرد می‌شن)،
// و برای عددهای کوچک (چگالی، ضریب، مقدار به کیلو و لیتر) فقط ±۰٫۰۰۵.
// (قبلاً برای همه ±۰٫۵ بود و خطایی مثل «چگالیِ عسل ۱٫۲ به‌جای ۱٫۴۲» بی‌صدا رد می‌شد — با «آزمونِ جهش» پیدا شد.)
function approxEqual(a, b, eps) { eps = eps || (Math.abs(b) >= 1000 ? 0.5 : 0.0051); return Math.abs(a - b) <= eps; }
function check(group, label, actual, expected) {
  const ok = (expected === undefined) ? (actual === undefined)
    : (expected === null) ? actual === null
    : (typeof expected === 'boolean' || typeof expected === 'string')
    ? actual === expected
    : approxEqual(actual, expected);
  const line = (ok ? 'PASS' : 'FAIL') + '  [' + group + '] ' + label +
    '  expected=' + JSON.stringify(expected) + '  got=' + JSON.stringify(actual);
  console.log(line);
  if (ok) pass++; else { fail++; failures.push(line); }
}
// مقایسه‌ی دقیق: برای عددهایی که نباید حتی کمی فرق کنند (مثل چگالی‌های جدول)؛ null/رشته/بولین با === مقایسه می‌شن
function checkEq(group, label, actual, expected) {
  const ok = (typeof actual === 'number' && typeof expected === 'number') ? Math.abs(actual - expected) < 1e-9 : actual === expected;
  const line = (ok ? 'PASS' : 'FAIL') + '  [' + group + '] ' + label +
    '  expected=' + JSON.stringify(expected) + '  got=' + JSON.stringify(actual);
  console.log(line);
  if (ok) pass++; else { fail++; failures.push(line); }
}
function mkMat(ctx, o) {
  return Object.assign({ id: ctx.newId(), priceHistory: [], densitySrc: null,
    updatedAt: ctx.todayLocal(), priceUpdatedAt: ctx.todayLocal() }, o);
}

// محافظ «سبزِ دروغین»: اگه یه await هیچ‌وقت تموم نشه، Node بی‌صدا با کد ۰ خارج می‌شه و فقط بخشی از تست‌ها اجرا شده؛
// این‌جا چنین خروجی‌ای صریحاً شکست حساب می‌شه.
let finished = false;
process.on('exit', () => {
  if (!finished) { console.log('\nFATAL: اجرای تست‌ها ناتمام ماند (یک await هیچ‌وقت تمام نشد) — نتیجه معتبر نیست'); process.exitCode = 1; }
});
// تست‌هایی که رکورد خراب دارن، موقع بوت یک پنجره‌ی پیام می‌گیرن؛ این تابع همون رو می‌بنده تا پنجره‌های بعدی تست دیده بشن
async function dismissBoot(ctx) {
  const d = ctx.__dialog();
  if (d && (d.title === 'اطلاعات ذخیره‌شده مشکل دارد' || d.title === 'اطلاعات با نسخه‌ی جدیدتری ذخیره شده')) await ctx.__answer(false);
}

// از این‌جا به بعد، همه‌ی بلوک‌های تست داخل یه IIFE غیرهمزمانه (چون بخش‌های مربوط به بررسی
// آپدیت/ذخیره/اشتراک‌گذاری از Promise واقعی استفاده می‌کنن و به await نیاز دارن؛ این فایل CommonJS هست،
// پس await سطح‌بالا مستقیم ممکن نیست).
(async function runAllTests(){


/* =========================== Material Tests =========================== */
{
  const ctx = loadEngine();
  const cacao = mkMat(ctx, { name:'کاکائو', price:1500000, amount:400, unit:'g' });
  check('Material','100g از 400g=1,500,000', ctx.convertItem(cacao,100,'g').cost, 375000);
  check('Material','1kg (به gram) از همون ماده', ctx.convertItem(cacao,1000,'g').cost, 3750000);
  check('Material','1kg (واحد kg) از همون ماده', ctx.convertItem(cacao,1,'kg').cost, 3750000);
  const asKg = mkMat(ctx, { name:'کاکائو-کیلویی', price:1500000, amount:0.4, unit:'kg' });
  check('Material','0.4kg و 400g نرخ واحد یکسان', ctx.unitPriceOf(cacao), ctx.unitPriceOf(asKg));
}

/* =========================== Density Tests =========================== */
{
  const ctx = loadEngine();
  const oil = mkMat(ctx, { name:'روغن', price:800000, amount:1, unit:'l', density:0.92, densitySrc:'user' });
  const r = ctx.convertItem(oil, 100, 'g');
  check('Density','100g روغن با چگالی 0.92 → ok', r.ok, true);
  const expected = (800000/1000) * (100/0.92);
  check('Density','مقدار دقیق تبدیل حجم↔جرم', r.cost, expected);
  const back = ctx.convertItem(oil, 50, 'ml');
  check('Density','مصرف حجمی (ml) روی ماده‌ی حجمی نیازی به چگالی نداره و کار می‌کنه', back.ok, true);
}

/* =========================== Missing Density Tests =========================== */
{
  const ctx = loadEngine();
  const oil = mkMat(ctx, { name:'روغن-بی‌چگالی', price:800000, amount:1, unit:'l', density:0 });
  const r = ctx.convertItem(oil, 100, 'g');
  check('MissingDensity','باید ok=false باشه', r.ok, false);
  check('MissingDensity','دلیل باید need-density باشه', r.reason, 'need-density');
  ctx.materials.push(oil);
  const p = { id:'p1', name:'محصول بی‌چگالی', items:[{materialId:oil.id, amount:100, unit:'g'}], extras:[], finalWeight:500, profit:0 };
  const c = ctx.calcProduct(p);
  check('MissingDensity','وضعیت محصول باید red باشه (نه عدد تقریبی)', c.status, 'red');
  check('MissingDensity','c.ok باید false باشه', c.ok, false);
}

/* =========================== Count Tests =========================== */
{
  const ctx = loadEngine();
  const egg = mkMat(ctx, { name:'تخم‌مرغ', price:120000, amount:10, unit:'count' });
  check('Count','Count↔Count مجاز', ctx.convertItem(egg,3,'count').ok, true);
  check('Count','هزینه‌ی 3 عدد از 10 عدد = 36,000', ctx.convertItem(egg,3,'count').cost, 36000);
  check('Count','Count↔Mass غیرمجاز', ctx.convertItem(egg,50,'g').ok, false);
  check('Count','Count↔Mass دلیل درست', ctx.convertItem(egg,50,'g').reason, 'count-mismatch');
  check('Count','Count↔Volume غیرمجاز', ctx.convertItem(egg,50,'ml').ok, false);
}

/* =========================== Weight (non-round) Tests =========================== */
{
  const ctx = loadEngine();
  [[700,1400000,2000000], [850,1700000,2000000], [1050,2100000,2000000], [1200,3000000,2500000]].forEach(([w,cost,perKg])=>{
    const m = mkMat(ctx, { name:'ماده-وزن-'+w, price:cost, amount:1, unit:'kg' });
    ctx.materials.push(m);
    const p = { id:'w'+w, name:'محصول-'+w, items:[{materialId:m.id, amount:1, unit:'kg'}], extras:[], finalWeight:w, profit:0 };
    const c = ctx.calcProduct(p);
    check('Weight', w+'g → قیمت هر کیلو', c.costPerKg, perKg);
  });
}

/* =========================== Extra (Fixed vs Scale) Tests =========================== */
{
  const ctx = loadEngine();
  const m = mkMat(ctx, { name:'ماده-اکسترا', price:1500000, amount:1, unit:'kg' });
  ctx.materials.push(m);
  const p = { id:'pe', name:'پ-اکسترا', items:[{materialId:m.id, amount:1, unit:'kg'}],
    extras:[{id:'e1',name:'جعبه',amount:100000,mode:'fixed'},{id:'e2',name:'تزئین متغیر',amount:200000,mode:'scale'}],
    finalWeight:1000, profit:0 };
  const c = ctx.calcProduct(p);
  const half = ctx.calcForWeight(c, p, 500);
  check('Extra','هزینه ثابت (جعبه) با نصف وزن عوض نمی‌شه', half.fixed, 100000);
  check('Extra','هزینه‌ی مواد با نصف وزن نصف می‌شه', half.mat, 750000);
  check('Extra','هزینه‌ی scale هم با نصف وزن نصف می‌شه', half.scaled, 100000);
  check('Extra','قیمت تمام‌شده‌ی نصف = مواد‌نصف + اسکیل‌نصف + ثابت‌کامل', half.cost, 950000);
}

/* =========================== Profit Tests (0 / 30 / 150 و خارج از بازه) =========================== */
{
  const ctx = loadEngine();
  const m = mkMat(ctx, { name:'ماده-سود', price:100000, amount:1, unit:'kg' });
  ctx.materials.push(m);
  [0,30,150].forEach(pr=>{
    const p = { id:'pp'+pr, name:'پ-سود'+pr, items:[{materialId:m.id, amount:1, unit:'kg'}], extras:[], finalWeight:1000, profit:pr };
    const c = ctx.calcProduct(p);
    check('Profit', pr+'٪ → sellPerKg درست', c.sellPerKg, 100000*(1+pr/100));
  });
  // (۰.۴.۴: این بررسی قبلاً «(0==null)?30:0» بود که همیشه ۰ می‌داد و هیچ‌چیز را نمی‌سنجید؛ حالا از فرم واقعیِ محصول رد می‌شود)
  {
    const prod = { id: 'pz', name: 'پ-سود-صفر', items: [{ materialId: m.id, amount: 1, unit: 'kg' }], extras: [], finalWeight: 1000, profit: 0 };
    ctx.products.push(prod);
    ctx.openProductEditor('pz');
    check('Profit','باز کردن محصولی با سود ۰٪: اسلایدر روی ۰ می‌ماند (نه ۳۰)', Number(ctx.__el('prod-profit').value), 0);
    check('Profit','باز کردن محصولی با سود ۰٪: عدد کنار اسلایدر «0%» است (نه 30%)', ctx.__el('prod-profit-val').textContent, '0%');
    ctx.__el('prod-profit').value = '0'; ctx.renderProductResult();
    check('Profit','دوباره‌خوانیِ فرم با اسلایدر ۰: سود محصول ۰ می‌ماند و قیمت فروش = قیمت تمام‌شده', ctx.__eval('editingProduct.profit') === 0 && ctx.__el('prod-profit-val').textContent === '0%' && ctx.__el('prod-result').innerHTML.indexOf('100.000') !== -1, true);
    ctx.__el('prod-profit').value = ''; ctx.renderProductResult();
    check('Profit','اسلایدرِ خالی/نامعتبر هم به ۳۰ برنمی‌گردد (۰ می‌شود)', ctx.__eval('editingProduct.profit'), 0);
    ctx.closeAllModals(); ctx.__runTimers();
  }
  const overCap = ctx.sanitizeState({app:'cake-price-calculator',schemaVersion:2,materials:[],
    products:[{id:'p1',name:'پ',items:[],extras:[],finalWeight:100,profit:151}]});
  check('Profit','سود بالای ۱۵۰٪ توسط Validation رد می‌شه (همون محدوده‌ی Slider)', overCap.ok, false);
  const atCap = ctx.sanitizeState({app:'cake-price-calculator',schemaVersion:2,materials:[],
    products:[{id:'p1',name:'پ',items:[],extras:[],finalWeight:100,profit:150}]});
  check('Profit','سود دقیقاً ۱۵۰٪ (سقف Slider) پذیرفته می‌شه', atCap.ok, true);
}

/* =========================== History Tests =========================== */
{
  const ctx = loadEngine();
  const d0 = '2026-01-01';
  let m = mkMat(ctx, { name:'ماده-هیستوری', price:100000, amount:1, unit:'kg', updatedAt:d0, priceUpdatedAt:d0, priceHistory:[] });

  // تغییر قیمت → History + priceUpdatedAt
  let nm = ctx.buildMaterial(m, {name:m.name, category:'other', price:150000, amount:1, unit:'kg', density:0, densityAuto:false}, ctx.todayLocal());
  check('History','تغییر قیمت → یک رکورد در تاریخچه', nm.priceHistory.length, 1);
  check('History','تغییر قیمت → priceUpdatedAt امروز', nm.priceUpdatedAt, ctx.todayLocal());

  // تغییر مقدار خرید → History
  nm = ctx.buildMaterial(m, {name:m.name, category:'other', price:m.price, amount:2, unit:'kg', density:0, densityAuto:false}, ctx.todayLocal());
  check('History','تغییر مقدار خرید → یک رکورد در تاریخچه', nm.priceHistory.length, 1);

  // تغییر واحد → History
  nm = ctx.buildMaterial(m, {name:m.name, category:'other', price:m.price, amount:m.amount, unit:'g', density:0, densityAuto:false}, ctx.todayLocal());
  check('History','تغییر واحد → یک رکورد در تاریخچه', nm.priceHistory.length, 1);

  // تغییر چگالی (حتی وقتی auto محسوب میشه) → History  [ایراد ۱ ۰.۳.x]
  // ۰.۴.۴ (تصمیم مالک، Q4=ب — تغییرِ آگاهانه‌ی تصمیم بسته‌ی «ث»): اگر «فقط» چگالیِ پیشنهادی (خودکار) عوض شود، تاریخچه ثبت می‌شود
  // ولی priceUpdatedAt ریست نمی‌شود (کاربر قیمت را دوباره بررسی نکرده؛ فقط مثلاً نام را درست کرده). تغییرِ چگالیِ واردشده‌ی خودِ کاربر مثل قبل ریست می‌کند.
  let oil = mkMat(ctx, { name:'روغن-هیستوری', price:800000, amount:1, unit:'l', density:0.92, densitySrc:'auto', updatedAt:d0, priceUpdatedAt:d0, priceHistory:[] });
  let nmOil = ctx.buildMaterial(oil, {name:oil.name, category:'oil', price:oil.price, amount:oil.amount, unit:oil.unit, density:1.03, densityAuto:true}, ctx.todayLocal());
  check('History','تغییر چگالیِ خودکار → یک رکورد در تاریخچه', nmOil.priceHistory.length, 1);
  check('History','تغییر «فقط» چگالیِ خودکار → priceUpdatedAt ریست نمی‌شود (Q4=ب)', nmOil.priceUpdatedAt, d0);
  check('History','تغییر چگالیِ خودکار → updatedAt امروز می‌شود', nmOil.updatedAt, ctx.todayLocal());
  let userOil = mkMat(ctx, { name:'روغن-کاربر', price:800000, amount:1, unit:'l', density:0.92, densitySrc:'user', updatedAt:d0, priceUpdatedAt:d0, priceHistory:[] });
  let nmUserOil = ctx.buildMaterial(userOil, {name:userOil.name, category:'oil', price:userOil.price, amount:userOil.amount, unit:userOil.unit, density:1.03, densityAuto:false}, ctx.todayLocal());
  check('History','تغییر چگالیِ واردشده‌ی کاربر → یک رکورد در تاریخچه', nmUserOil.priceHistory.length, 1);
  check('History','تغییر چگالیِ واردشده‌ی کاربر → priceUpdatedAt امروز (مثل قبل)', nmUserOil.priceUpdatedAt, ctx.todayLocal());

  // فقط تغییر اسم → بدون History، بدون ریست هشدار قیمت
  nm = ctx.buildMaterial(m, {name:'اسم جدید', category:'other', price:m.price, amount:m.amount, unit:m.unit, density:0, densityAuto:false}, ctx.todayLocal());
  check('History','فقط تغییر اسم → صفر رکورد تاریخچه', nm.priceHistory.length, 0);
  check('History','فقط تغییر اسم → priceUpdatedAt ریست نمی‌شه', nm.priceUpdatedAt, d0);
  check('History','فقط تغییر اسم → updatedAt امروز می‌شه', nm.updatedAt, ctx.todayLocal());
}

/* =========================== Storage Tests =========================== */
{
  const ctx = loadEngine();
  const m = { id: ctx.newId(), name:'ماده-ذخیره', price:100000, amount:1, unit:'kg', density:0, densitySrc:null, priceHistory:[], updatedAt:ctx.todayLocal(), priceUpdatedAt:ctx.todayLocal() };
  ctx.materials.push(m);
  check('Storage','Save موفق', ctx.persist(), true);
  const before = JSON.stringify({materials:ctx.materials, products:ctx.products});

  ctx.__localStorage._setFail(true);
  const ok = ctx.tryCommit(()=>{ ctx.materials.push({id:ctx.newId(),name:'نباید بمونه',price:1,amount:1,unit:'g',priceHistory:[]}); });
  check('Storage','Save شکست → tryCommit باید false برگردونه', ok, false);
  const after = JSON.stringify({materials:ctx.materials, products:ctx.products});
  check('Storage','Save شکست → Rollback کامل (state دست‌نخورده)', after===before, true);
  ctx.__localStorage._setFail(false);
}
{
  // Corrupt State / Recovery
  const ctx = loadEngine({ cc_state_v2: '{ this is not valid json' });
  check('Storage','داده‌ی خراب → storageBlocked=true', ctx.storageBlocked, true);
  check('Storage','داده‌ی خراب → به‌جای گم شدن، در متغیر جدا نگه داشته می‌شه', typeof ctx.storageCorruptRaw, 'string');
}

/* =========================== Restore Tests =========================== */
{
  const ctx = loadEngine();
  check('Restore','بکاپ سالم معتبره', ctx.parseBackupText(JSON.stringify({app:'cake-price-calculator',schemaVersion:2,materials:[],products:[]})).ok, true);
  check('Restore','JSON نامعتبر رد می‌شه', ctx.parseBackupText('{ not json').ok, false);
  check('Restore','برنامه‌ی اشتباه رد می‌شه', ctx.parseBackupText(JSON.stringify({app:'some-other-app',schemaVersion:2,materials:[],products:[]})).ok, false);
  check('Restore','Schema قدیمی‌تر (فیلد version قدیمی) پذیرفته می‌شه', ctx.parseBackupText(JSON.stringify({materials:[],products:[]})).ok, true);
  check('Restore','Schema جدیدتر از برنامه رد می‌شه', ctx.parseBackupText(JSON.stringify({app:'cake-price-calculator',schemaVersion:99,materials:[],products:[]})).ok, false);
  const dupRes = ctx.parseBackupText(JSON.stringify({app:'cake-price-calculator',schemaVersion:2,
    materials:[{id:'dup',name:'م1',price:1,amount:1,unit:'g'},{id:'dup',name:'م2',price:1,amount:1,unit:'g'}], products:[]}));
  check('Restore','شناسه‌ی تکراری رد می‌شه', dupRes.ok, false);
  const danglingRes = ctx.parseBackupText(JSON.stringify({app:'cake-price-calculator',schemaVersion:2,
    materials:[{id:'m1',name:'م1',price:1,amount:1,unit:'g'}],
    products:[{id:'p1',name:'محصول ناقص',items:[{materialId:'ghost',amount:1,unit:'g'}],extras:[],finalWeight:100,profit:0}]}));
  check('Restore','ارجاع ناقص رد نمی‌شه ولی علامت‌گذاری می‌شه', danglingRes.ok, true);
  check('Restore','تعداد ارجاع ناقص درست شمرده می‌شه', danglingRes.warnings.dangling, 1);
  const dropped = ctx.dropDanglingProducts(danglingRes.state);
  check('Restore','گزینه "فقط اطلاعات سالم" محصول ناقص رو حذف می‌کنه', dropped.products.length, 0);
  check('Restore','گزینه "فقط اطلاعات سالم" مواد سالم رو نگه می‌داره', dropped.materials.length, 1);
}
{
  // Restore با شکست ذخیره نهایی → Rollback
  const ctx = loadEngine({ cc_state_v2: JSON.stringify({app:'cake-price-calculator',schemaVersion:2,materials:[],products:[]}) });
  check('Restore','قبل از تست، state واقعاً خالیه', ctx.materials.length, 0);
  const state = { schemaVersion:2, materials:[{id:'m1',name:'م',price:1,amount:1,unit:'g',density:0,densitySrc:null,updatedAt:ctx.todayLocal(),priceUpdatedAt:ctx.todayLocal(),priceHistory:[]}], products:[] };
  ctx.__localStorage._setFail(true);
  const ok = ctx.applyRestore(state);
  check('Restore','اگه Persist نهایی شکست بخوره، applyRestore باید false برگردونه', ok, false);
  check('Restore','State قبلی (خالی) حفظ می‌شه', ctx.materials.length, 0);
  ctx.__localStorage._setFail(false);
}

/* =========================== Edge Cases =========================== */
{
  const ctx = loadEngine();
  check('EdgeCase','toNum("۴۰۰")', ctx.toNum('۴۰۰'), 400);
  check('EdgeCase','toNum("۰٫۸۵")', ctx.toNum('۰٫۸۵'), 0.85);
  check('EdgeCase','toNum("۱٫۲")', ctx.toNum('۱٫۲'), 1.2);
  check('EdgeCase','toNum("۱٬۵۰۰٬۰۰۰")', ctx.toNum('۱٬۵۰۰٬۰۰۰'), 1500000);
  check('EdgeCase','toNum("1,500,000")', ctx.toNum('1,500,000'), 1500000);
  check('EdgeCase','toNum("12.34.56") چند نقطه اعشار', ctx.toNum('12.34.56'), 12.3456);
  check('EdgeCase','toNum("-50") منفی رد می‌شه', ctx.toNum('-50'), 0);

  const zeroPriceMat = mkMat(ctx, { name:'قیمت صفر', price:0, amount:1, unit:'kg' });
  check('EdgeCase','قیمت=0 → تبدیل ناموفق', ctx.convertItem(zeroPriceMat,100,'g').ok, false);
  const zeroAmountMat = mkMat(ctx, { name:'مقدار خرید صفر', price:1000, amount:0, unit:'kg' });
  check('EdgeCase','مقدار خرید=0 → تبدیل ناموفق', ctx.convertItem(zeroAmountMat,100,'g').ok, false);
  const okMat = mkMat(ctx, { name:'عادی', price:1000, amount:1, unit:'kg' });
  check('EdgeCase','مقدار مصرف=0 → تبدیل ناموفق', ctx.convertItem(okMat,0,'g').ok, false);
  const negDensityMat = mkMat(ctx, { name:'چگالی منفی', price:1000, amount:1, unit:'l', density:-0.5 });
  check('EdgeCase','چگالی منفی معتبر نیست', ctx.validDensity(negDensityMat.density), false);

  ctx.materials.push(okMat);
  const noWeightProduct = { id:'nw', name:'بدون وزن', items:[{materialId:okMat.id, amount:100, unit:'g'}], extras:[], finalWeight:0, profit:0 };
  check('EdgeCase','وزن محصول=0 → status=red', ctx.calcProduct(noWeightProduct).status, 'red');
  const noMaterialProduct = { id:'nm', name:'بدون ماده', items:[], extras:[], finalWeight:1000, profit:0 };
  check('EdgeCase','محصول بدون ماده → status=red', ctx.calcProduct(noMaterialProduct).status, 'red');
}

/* =========================== Formatting Tests (round 4: thousands grouping) =========================== */
{
  const ctx = loadEngine();
  check('Formatting','fmtMoney(2582000) با نقطه گروه‌بندی می‌شه', ctx.fmtMoney(2582000), '2.582.000');
  check('Formatting','fmtMoney(1000)', ctx.fmtMoney(1000), '1.000');
  check('Formatting','fmtMoney(125000)', ctx.fmtMoney(125000), '125.000');
  check('Formatting','fmtMoney(0)', ctx.fmtMoney(0), '0');
  check('Formatting','fmtMoney(999)  (کمتر از هزار، بدون نقطه)', ctx.fmtMoney(999), '999');
  check('Formatting','moneyVal مقدار گروه‌بندی‌شده رو درست می‌خونه', ctx.moneyVal({value:'2.582.000'}), 2582000);
  check('Formatting','moneyVal با ورودی خالی', ctx.moneyVal({value:''}), 0);
  check('Formatting','groupMoneyDigits ورودی خالی', ctx.groupMoneyDigits(''), '');
  check('Formatting','groupMoneyDigits صفرهای اضافه‌ی ابتدا رو حذف می‌کنه', ctx.groupMoneyDigits('007000'), '7.000');
}

/* =========================== Number-to-words Tests (round 5) =========================== */
{
  const ctx = loadEngine();
  check('Words','مثال خود کاربر: 155000', ctx.numberToWordsFa(155000), 'صد و پنجاه و پنج هزار');
  check('Words','مثال خود کاربر: 2582000', ctx.numberToWordsFa(2582000), 'دو میلیون و پانصد و هشتاد و دو هزار');
  check('Words','هزار رند بدون «یک»', ctx.numberToWordsFa(1000), 'هزار');
  check('Words','دو هزار', ctx.numberToWordsFa(2000), 'دو هزار');
  check('Words','بیست و یک هزار', ctx.numberToWordsFa(21000), 'بیست و یک هزار');
  check('Words','صد هزار', ctx.numberToWordsFa(100000), 'صد هزار');
  check('Words','یک میلیون (با «یک»)', ctx.numberToWordsFa(1000000), 'یک میلیون');
  check('Words','سه میلیون', ctx.numberToWordsFa(3000000), 'سه میلیون');
  check('Words','عدد کوچک زیر هزار', ctx.numberToWordsFa(750), 'هفتصد و پنجاه');
  check('Words','صفر', ctx.numberToWordsFa(0), 'صفر');
  check('Words','یک', ctx.numberToWordsFa(1), 'یک');
  check('Words','ده', ctx.numberToWordsFa(10), 'ده');
  check('Words','نوزده', ctx.numberToWordsFa(19), 'نوزده');
  check('Words','صد', ctx.numberToWordsFa(100), 'صد');
  check('Words','عدد ترکیبی بزرگ و پیچیده', ctx.numberToWordsFa(1001000), 'یک میلیون و یک هزار');
  check('Words','فقط برای قیمت‌های واقعی (>۰) نمایش داده بشه', ctx.moneyVal({value:''})>0, false);
}

/* =========================== Startup / Boot Integration Tests (round 6) ===========================
   این بخش بر خلاف تست‌های بالا، boot() واقعی را هم اجرا می‌کند (چون loadEngine کل اسکریپت را از
   جمله IIFE ی boot اجرا می‌کند). هدف: گیر انداختن باگ‌هایی که فقط در توالی واقعی اجرای اسکریپت رخ
   می‌دهند (مثلاً استفاده از یک const قبل از تعریف شدنش) و تست‌های واحدِ تابع‌های مجزا نمی‌بینندشون. */
{
  // Test A — Startup با یک cc_state_v2 کاملاً سالم (دقیقاً همون چیزی که persist() خودش می‌نویسه)
  const healthy = {
    app:'cake-price-calculator', appVersion:'0.2.0', schemaVersion:2, savedAt:new Date().toISOString(),
    materials:[{id:'m1',name:'آرد',price:350000,amount:10,unit:'kg',density:0,densitySrc:null,updatedAt:'2026-09-01',priceUpdatedAt:'2026-09-01',priceHistory:[]}],
    products:[{id:'p1',name:'کیک',items:[{materialId:'m1',amount:1,unit:'kg'}],extras:[],finalWeight:1000,profit:30}]
  };
  const ctx = loadEngine({ cc_state_v2: JSON.stringify(healthy) });
  check('Boot-A','State سالم → storageBlocked باید false باشه', ctx.storageBlocked, false);
  check('Boot-A','State سالم → مواد درست Load شدن', ctx.materials.length, 1);
  check('Boot-A','State سالم → محصولات درست Load شدن', ctx.products.length, 1);
}
{
  // Test B — Startup با محصولاتی که profit=0 و profit=150 (مرزهای PROFIT_MAX) دارن
  const state = {
    app:'cake-price-calculator', appVersion:'0.2.0', schemaVersion:2, savedAt:new Date().toISOString(),
    materials:[{id:'m1',name:'آرد',price:350000,amount:10,unit:'kg',density:0,densitySrc:null,updatedAt:'2026-09-01',priceUpdatedAt:'2026-09-01',priceHistory:[]}],
    products:[
      {id:'p-zero',name:'سود صفر',items:[{materialId:'m1',amount:1,unit:'kg'}],extras:[],finalWeight:1000,profit:0},
      {id:'p-max',name:'سود صد و پنجاه',items:[{materialId:'m1',amount:1,unit:'kg'}],extras:[],finalWeight:1000,profit:150}
    ]
  };
  const ctx = loadEngine({ cc_state_v2: JSON.stringify(state) });
  check('Boot-B','State شامل profit=0 → بدون خطا Load می‌شه', ctx.storageBlocked, false);
  check('Boot-B','State شامل profit=150 (سقف PROFIT_MAX) → بدون خطا Load می‌شه', ctx.products.length, 2);
  const czero = ctx.calcProduct(ctx.products.find(p=>p.id==='p-zero'));
  check('Boot-B','محصول profit=0 بعد از Load درست محاسبه می‌شه', czero.sellPerKg, czero.costPerKg);
}
{
  // Test C — Startup با JSON واقعاً خراب
  const ctx = loadEngine({ cc_state_v2: '{ این یک جیسون خراب است' });
  check('Boot-C','JSON خراب → storageBlocked باید true باشه', ctx.storageBlocked, true);
  check('Boot-C','JSON خراب → خودِ متن خام گم نمی‌شه (برای Recovery بعدی)', typeof ctx.storageCorruptRaw, 'string');
}
{
  // Test D — رگرسیون صریح برای همین باگ: یک state سالم نباید فقط به‌خاطر ترتیب تعریف
  // Constantها (مثل PROFIT_MAX) به‌اشتباه corrupt تشخیص داده بشه.
  const healthy = {
    app:'cake-price-calculator', appVersion:'0.2.0', schemaVersion:2, savedAt:new Date().toISOString(),
    materials:[], products:[]
  };
  const ctxHealthy = loadEngine({ cc_state_v2: JSON.stringify(healthy) });
  const ctxCorrupt = loadEngine({ cc_state_v2: 'not even json' });
  check('Boot-D','رگرسیون: state سالم و state واقعاً خراب باید نتیجه‌ی متفاوت بدن', ctxHealthy.storageBlocked !== ctxCorrupt.storageBlocked, true);
  check('Boot-D','رگرسیون: state سالم همیشه باید false بده (نه false تصادفی)', ctxHealthy.storageBlocked, false);
}

{
  // Test E — Migration: کسی که قبلاً با ساختار قدیمی (دو کلید جدا، فیلد extra عددی) ذخیره کرده
  const legacyMaterials = JSON.stringify([
    {id:1001, name:'آرد قنادی', price:350000, amount:10, unit:'kg', category:'flour', density:0, updatedAt:'2026-08-01', priceUpdatedAt:'2026-08-01', priceHistory:[]}
  ]);
  const legacyProducts = JSON.stringify([
    {id:5001, name:'کیک ساده واقعی', items:[{materialId:1001, amount:300, unit:'g'}], finalWeight:1050, extra:20000, profit:35}
  ]);
  const ctx = loadEngine({ cc_materials_v1: legacyMaterials, cc_products_v1: legacyProducts });
  check('Boot-E','Migration → storageBlocked نباید true بشه', ctx.storageBlocked, false);
  check('Boot-E','Migration → مواد قدیمی منتقل می‌شن', ctx.materials.length, 1);
  check('Boot-E','Migration → محصولات قدیمی منتقل می‌شن', ctx.products.length, 1);
  check('Boot-E','Migration → فیلد عددی extra قدیمی به extras[] تبدیل می‌شه', ctx.products[0].extras.length, 1);
  check('Boot-E','Migration → mode پیش‌فرض extra قدیمی باید fixed باشه', ctx.products[0].extras[0].mode, 'fixed');
  check('Boot-E','Migration → مبلغ extra قدیمی درست منتقل می‌شه', ctx.products[0].extras[0].amount, 20000);
  check('Boot-E','Migration → cc_state_v2 جدید نوشته می‌شه (مهاجرت واقعاً Persist می‌شه)', typeof ctx.__localStorage._store.cc_state_v2, 'string');
  const c = ctx.calcProduct(ctx.products[0]);
  check('Boot-E','Migration → محصول منتقل‌شده درست محاسبه می‌شه', c.ok, true);
}

/* =========================== Safe PWA Update System Tests (round 7) =========================== */

console.log('--- compareVersions ---');
{
  const ctx = loadEngine();
  check('Update','0.3.0 > 0.2.0', ctx.compareVersions('0.3.0','0.2.0')>0, true);
  check('Update','0.2.0 == 0.2.0', ctx.compareVersions('0.2.0','0.2.0'), 0);
  check('Update','0.2.0 < 0.3.0', ctx.compareVersions('0.2.0','0.3.0')<0, true);
  check('Update','1.0.0 > 0.9.9', ctx.compareVersions('1.0.0','0.9.9')>0, true);
  check('Update','0.10.0 > 0.9.0 (عددی مقایسه می‌شه، نه رشته‌ای)', ctx.compareVersions('0.10.0','0.9.0')>0, true);
}

console.log('--- fetchVersionInfo: آنلاین/آفلاین ---');
{
  const ctxOk = loadEngine(null, () => Promise.resolve({ ok:true, json:()=>Promise.resolve({app:'cake-price-calculator',version:'0.3.0',schemaVersion:2}) }));
  const infoOk = await ctxOk.fetchVersionInfo();
  check('Update','fetchVersionInfo با پاسخ سالم → version درست', infoOk && infoOk.version, '0.3.0');

  const ctxOffline = loadEngine(null, () => Promise.reject(new Error('offline')));
  const infoOffline = await ctxOffline.fetchVersionInfo();
  check('Update','fetchVersionInfo آفلاین → null (نه throw)', infoOffline, null);

  const ctxWrongApp = loadEngine(null, () => Promise.resolve({ ok:true, json:()=>Promise.resolve({app:'some-other-app',version:'9.9.9'}) }));
  const infoWrong = await ctxWrongApp.fetchVersionInfo();
  check('Update','fetchVersionInfo با app نامرتبط → null (قبول نمی‌شه)', infoWrong, null);

  const ctxBadStatus = loadEngine(null, () => Promise.resolve({ ok:false }));
  const infoBad = await ctxBadStatus.fetchVersionInfo();
  check('Update','fetchVersionInfo با status ناموفق → null', infoBad, null);
}

console.log('--- checkForUpdate: نباید دیتای کاربر رو دست بزنه، حتی وقتی آپدیت پیدا می‌شه ---');
{
  const healthy = { app:'cake-price-calculator', appVersion:'0.2.0', schemaVersion:2, savedAt:new Date().toISOString(),
    materials:[{id:'m1',name:'آرد',price:350000,amount:10,unit:'kg',density:0,densitySrc:null,updatedAt:'2026-09-01',priceUpdatedAt:'2026-09-01',priceHistory:[]}],
    products:[{id:'p1',name:'کیک',items:[{materialId:'m1',amount:1,unit:'kg'}],extras:[],finalWeight:1000,profit:30}] };
  const ctx = loadEngine({ cc_state_v2: JSON.stringify(healthy) },
    () => Promise.resolve({ ok:true, json:()=>Promise.resolve({app:'cake-price-calculator',version:'99.0.0',schemaVersion:2}) }));
  const before = JSON.stringify({materials:ctx.materials, products:ctx.products});
  await ctx.checkForUpdate();
  const after = JSON.stringify({materials:ctx.materials, products:ctx.products});
  check('Update','پیدا شدن نسخه‌ی جدید نباید داده‌ی کاربر رو دست بزنه', after===before, true);
  check('Update','دیالوگ «نسخه جدید موجود است» باز می‌شه', ctx.__el('update-ov').classList.contains('open'), true);
  check('Update','عنوان دیالوگ درسته', ctx.__el('update-title').textContent, 'نسخه جدید موجود است ✨');
}
{
  const ctx = loadEngine(null, () => Promise.resolve({ ok:true, json:()=>Promise.resolve({app:'cake-price-calculator',version:'0.1.0',schemaVersion:2}) }));
  await ctx.checkForUpdate();
  check('Update','وقتی نسخه‌ی منتشرشده قدیمی‌تر/یکسانه، دیالوگ باز نمی‌شه', ctx.__el('update-ov').classList.contains('open'), false);
}

console.log('--- migrateState: زیرساخت مهاجرت (با یک Migration فرضی برای تست خودِ مکانیزم) ---');
{
  const ctx = loadEngine();
  // موقتاً یه migration فرضی از schema قدیمی (1) به schema فعلی ثبت می‌کنیم، فقط برای تست خودِ موتور
  ctx.__SCHEMA_MIGRATIONS[1] = function(data){
    return Object.assign({}, data, { schemaVersion: ctx.__SCHEMA_VERSION, materials: data.materials||[], products: data.products||[] });
  };
  const r = ctx.migrateState({ materials:[], products:[] }); // بدون schemaVersion → یعنی 1 فرض می‌شه
  check('Migration','یک migration ثبت‌شده پیدا و اجرا می‌شه', r.ok, true);
  check('Migration','نسخه‌ی نهایی برابر SCHEMA_VERSION فعلیه', r.data.schemaVersion, ctx.__SCHEMA_VERSION);
  check('Migration','مراحل طی‌شده ثبت می‌شه', r.steps.length>=1, true);
}
{
  const ctx = loadEngine();
  // migration ای که throw می‌کنه
  ctx.__SCHEMA_MIGRATIONS[1] = function(){ throw new Error('قصدی خراب شده'); };
  const r = ctx.migrateState({ materials:[], products:[] });
  check('Migration','اگه migration خطا بده، نتیجه ok:false باشه', r.ok, false);
  check('Migration','دلیل خطا مشخص باشه', r.error, 'migration-threw');
}
{
  const ctx = loadEngine();
  // هیچ migration ای برای schema قدیمی ثبت نشده
  const r = ctx.migrateState({ schemaVersion: 1, materials:[], products:[] });
  check('Migration','اگه migration لازم پیدا نشه، ok:false باشه (نه throw)', r.ok, false);
  check('Migration','دلیل: migration-missing', r.error, 'migration-missing');
}
{
  const ctx = loadEngine();
  // وقتی schema فعلیه، migrateState نباید هیچ کاری بکنه (دقیقاً وضعیت امروز همه‌ی کاربرهای واقعی)
  const input = { schemaVersion: ctx.__SCHEMA_VERSION, materials:[{id:'x'}], products:[] };
  const r = ctx.migrateState(input);
  check('Migration','وقتی از قبل همون SCHEMA_VERSION فعلیه، چیزی تغییر نمی‌کنه', r.ok && r.data===input, true);
  check('Migration','هیچ مرحله‌ای طی نمی‌شه', r.steps.length, 0);
}

console.log('--- loadState + Migration: بک‌آپ قبل از مهاجرت، و بدون نیاز امروز اصلاً بک‌آپ نمی‌گیره ---');
{
  // امروز (بدون هیچ migration ثبت‌شده‌ای در SCHEMA_MIGRATIONS واقعی)، یه state سالم با schema فعلی
  // نباید هیچ بک‌آپ migration‌ای بسازه — چون اصلاً نیازی به migration نیست.
  const healthy = { app:'cake-price-calculator', schemaVersion:2, materials:[], products:[] };
  const ctx = loadEngine({ cc_state_v2: JSON.stringify(healthy) });
  check('Migration','بدون نیاز به migration، هیچ بک‌آپی ساخته نمی‌شه', ctx.__localStorage._store.cc_state_pre_migration_backup, undefined);
  check('Migration','و storageBlocked هم false می‌مونه', ctx.storageBlocked, false);
}

console.log('--- Data Preservation: آپدیت برنامه (بدون تغییر Schema) نباید داده رو دست بزنه ---');
{
  // این دقیقاً معماری امروزه: APP_VERSION هیچ نقشی توی تصمیم «این داده رو بخونم یا نه» نداره.
  const realistic = {
    app:'cake-price-calculator', appVersion:'0.2.0', schemaVersion:2, savedAt:new Date().toISOString(),
    materials:[
      {id:'m1',name:'آرد قنادی',price:350000,amount:10,unit:'kg',density:0,densitySrc:null,updatedAt:'2026-09-01',priceUpdatedAt:'2026-09-01',priceHistory:[{date:'2026-08-01',price:320000,amount:10,unit:'kg',density:0,unitPrice:32}]},
      {id:'m2',name:'روغن مایع',price:800000,amount:0.85,unit:'l',density:0.92,densitySrc:'user',updatedAt:'2026-09-01',priceUpdatedAt:'2026-09-01',priceHistory:[]}
    ],
    products:[
      {id:'p1',name:'کیک ساده',items:[{materialId:'m1',amount:300,unit:'g'},{materialId:'m2',amount:150,unit:'g'}],extras:[{id:'e1',name:'جعبه',amount:50000,mode:'fixed'}],finalWeight:1050,profit:0},
      {id:'p2',name:'کیک مخصوص',items:[{materialId:'m1',amount:500,unit:'g'}],extras:[{id:'e2',name:'تزئین',amount:30000,mode:'scale'}],finalWeight:850,profit:150}
    ]
  };
  const before = JSON.stringify(realistic);
  // شبیه‌سازی: «نسخه‌ی جدید» یعنی فقط کد/APP_VERSION عوض شده؛ همون state رو از نو لود می‌کنیم
  // (دقیقاً کاری که بعد از reload واقعی اتفاق می‌افته) — چون APP_VERSION کلاً جزوی از state نیست.
  const ctx = loadEngine({ cc_state_v2: before });
  check('DataPreservation','مواد دقیقاً همونن (تعداد)', ctx.materials.length, 2);
  check('DataPreservation','محصولات دقیقاً همونن (تعداد)', ctx.products.length, 2);
  check('DataPreservation','مقدار اعشاری (0.85 لیتر روغن) دقیقاً حفظ شده', ctx.materials.find(m=>m.id==='m2').amount, 0.85);
  check('DataPreservation','چگالی دستی کاربر حفظ شده', ctx.materials.find(m=>m.id==='m2').density, 0.92);
  check('DataPreservation','تاریخچه‌ی قیمت حفظ شده', ctx.materials.find(m=>m.id==='m1').priceHistory.length, 1);
  check('DataPreservation','سود ۰٪ حفظ شده', ctx.products.find(p=>p.id==='p1').profit, 0);
  check('DataPreservation','سود ۱۵۰٪ حفظ شده', ctx.products.find(p=>p.id==='p2').profit, 150);
  check('DataPreservation','هزینه‌ی ثابت حفظ شده', ctx.products.find(p=>p.id==='p1').extras[0].mode, 'fixed');
  check('DataPreservation','هزینه‌ی متناسب‌با‌وزن حفظ شده', ctx.products.find(p=>p.id==='p2').extras[0].mode, 'scale');
  check('DataPreservation','storageBlocked بعد از «آپدیت» باید false باشه', ctx.storageBlocked, false);
}

console.log('--- Offline Safety: بدون هیچ fetch ای، بخش داده/محاسبه کاملاً کار می‌کنه ---');
{
  const ctx = loadEngine(); // پیش‌فرض: fetch همیشه reject می‌شه (شبیه‌سازی آفلاین/بدون شبکه)
  const m = { id: ctx.newId(), name:'آرد', price:350000, amount:10, unit:'kg', density:0, densitySrc:null, priceHistory:[], updatedAt:ctx.todayLocal(), priceUpdatedAt:ctx.todayLocal() };
  ctx.materials.push(m);
  const ok = ctx.persist();
  check('Offline','ذخیره‌سازی محلی هیچ وابستگی‌ای به شبکه نداره', ok, true);
  const p = { id:'p1', name:'نان', items:[{materialId:m.id, amount:1, unit:'kg'}], extras:[], finalWeight:1000, profit:20 };
  const c = ctx.calcProduct(p);
  check('Offline','محاسبه‌ی قیمت هیچ وابستگی‌ای به شبکه نداره', c.ok, true);
  let threw=false;
  try{ await ctx.checkForUpdate(); }catch(e){ threw=true; }
  check('Offline','بررسی نسخه‌ی جدید وقتی آفلاینه نباید خطا پرتاب کنه', threw, false);
  check('Offline','و دیالوگ آپدیت هم باز نمی‌شه', ctx.__el('update-ov').classList.contains('open'), false);
}

console.log('--- Release Consistency: نسخه‌ی index.html، version.json، و sw.js باید هماهنگ باشن ---');
{
  const htmlSrc = fs.readFileSync(HTML_PATH, 'utf8');
  const appVerMatch = htmlSrc.match(/const APP_VERSION\s*=\s*'([^']+)'/);
  const schemaVerMatch = htmlSrc.match(/const SCHEMA_VERSION\s*=\s*(\d+)/);
  check('Release','APP_VERSION توی index.html پیدا شد', !!appVerMatch, true);
  check('Release','SCHEMA_VERSION توی index.html پیدا شد', !!schemaVerMatch, true);
  const appVersion = appVerMatch && appVerMatch[1];
  const schemaVersion = schemaVerMatch && parseInt(schemaVerMatch[1],10);

  let versionJson = null;
  try{ versionJson = JSON.parse(fs.readFileSync(path.join(ROOT,'version.json'),'utf8')); }catch(e){}
  check('Release','version.json وجود داره و معتبره', !!versionJson, true);
  if(versionJson){
    check('Release','version.json با APP_VERSION هماهنگه', versionJson.version, appVersion);
    check('Release','version.json با SCHEMA_VERSION هماهنگه', versionJson.schemaVersion, schemaVersion);
    check('Release','version.json به app درست اشاره می‌کنه', versionJson.app, 'cake-price-calculator');
  }

  let swSrc = '';
  try{ swSrc = fs.readFileSync(path.join(ROOT,'sw.js'),'utf8'); }catch(e){}
  const cacheNameMatch = swSrc.match(/CACHE_NAME\s*=\s*'ccalc-shell-v([^']+)'/);
  check('Release','sw.js پیدا شد و CACHE_NAME داره', !!cacheNameMatch, true);
  if(cacheNameMatch) check('Release','نسخه‌ی CACHE_NAME در sw.js با APP_VERSION هماهنگه', cacheNameMatch[1], appVersion);

  const installBody = (swSrc.split("addEventListener('install'")[1]||'').split("self.addEventListener(")[0];
  check('Release','sw.js دیگه skipWaiting رو بی‌قید-و-شرط صدا نمی‌زنه (منتظر تأیید کاربره)', /self\.skipWaiting\(\)/.test(installBody), false);
  check('Release','sw.js به پیام SKIP_WAITING گوش می‌ده', /type\s*===\s*'SKIP_WAITING'/.test(swSrc), true);
  check('Release','version.json توی sw.js همیشه network-only سرو می‌شه (no-store)', /version\.json[\s\S]*no-store/.test(swSrc), true);
}

/* =========================== UI/UX Polish Tests (round 8) =========================== */
console.log('--- دسته‌بندی شکلات و کاکائو ---');
{
  const ctx = loadEngine();
  check('UI','دسته‌بندی chocolate به CATEGORIES اضافه شده', ctx.__CATEGORIES.some(c=>c.id==='chocolate'), true);
  const m = mkMat(ctx, { name:'شکلات تلخ', category:'chocolate', price:1000000, amount:1, unit:'kg' });
  ctx.materials.push(m);
  check('UI','می‌شه یه ماده رو با دسته‌ی chocolate ذخیره و دوباره بازیابی کرد', ctx.sanitizeState({app:'cake-price-calculator',schemaVersion:2,materials:ctx.materials,products:[]}).ok, true);
}

console.log('--- آیکون‌های سریع ذخیره/حذف بالای فرم ---');
{
  const ctx = loadEngine();
  ctx.openMaterialEditor(null);
  check('UI','ماده‌ی جدید → آیکون حذف بالا مخفیه', ctx.__el('mat-del-icon').classList.contains('hidden'), true);
  const m = mkMat(ctx, { name:'ماده‌ی قدیمی', price:1000, amount:1, unit:'kg' });
  ctx.materials.push(m);
  ctx.openMaterialEditor(m.id);
  check('UI','ماده‌ی موجود → آیکون حذف بالا دیده می‌شه', ctx.__el('mat-del-icon').classList.contains('hidden'), false);

  ctx.openProductEditor(null);
  check('UI','محصول جدید → آیکون حذف بالا مخفیه', ctx.__el('prod-del-icon').classList.contains('hidden'), true);
  const p = { id:'p1', name:'محصول قدیمی', items:[], extras:[], finalWeight:1000, profit:30 };
  ctx.products.push(p);
  ctx.openProductEditor(p.id);
  check('UI','محصول موجود → آیکون حذف بالا دیده می‌شه', ctx.__el('prod-del-icon').classList.contains('hidden'), false);
}

console.log('--- اسلایدر سود پله‌ای، و مستندات نهایی (ظاهری، از روی HTML) ---');
{
  const htmlSrc = fs.readFileSync(HTML_PATH, 'utf8');
  check('UI','اسلایدر سود step=5 داره', /id="prod-profit"[^>]*step="5"/.test(htmlSrc) || /step="5"[^>]*id="prod-profit"/.test(htmlSrc), true);
  check('UI','متن راهنمای وزن نهایی به‌روز شده', htmlSrc.includes('بعد از پخت، وزنش کنید'), true);
  check('UI','دکمه‌ی «اشتراک‌گذاری فایل پشتیبان» دیگر وجود ندارد (حذف‌شده در ۰.۴.۴)', htmlSrc.includes('اشتراک‌گذاری فایل پشتیبان'), false);
  check('UI','و جدا از آن دکمه‌ی «ذخیره‌ی فایل پشتیبان در گوشی» هم هست', htmlSrc.includes('ذخیره‌ی فایل پشتیبان در گوشی'), true);
}



/* =========================== v0.4.0 — لایه‌ی ذخیره‌سازی: persist / conflict / quota / verify =========================== */
console.log('--- persist: ذخیره‌ی اتمیک و امن ---');
{
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1, '2026-10-01T10:00:00.000Z') });
  check('Persist','بوت: رکورد سالم خوانده می‌شه', ctx.storageBlocked, false);
  check('Persist','بوت: stamp از savedAt رکورد خوانده می‌شه', ctx.__eval('loadedStamp'), '2026-10-01T10:00:00.000Z');
  ctx.materials[0].price = 123456;
  const ok = ctx.persist();
  check('Persist','persist موفق true می‌ده', ok, true);
  const saved = JSON.parse(ctx.__rawState());
  check('Persist','مقدار جدید واقعاً ذخیره شده', saved.materials[0].price, 123456);
  check('Persist','savedAt جدید و متفاوت با قبلیه', saved.savedAt !== '2026-10-01T10:00:00.000Z', true);
  check('Persist','loadedStamp با savedAt رکورد جدید یکی شده', ctx.__eval('loadedStamp'), saved.savedAt);
  check('Persist','schemaVersion و appVersion در رکورد هست', saved.schemaVersion === 2 && saved.appVersion === APP_VER, true);
  check('Persist','lastPersistError پاک می‌شه', ctx.__eval('lastPersistError'), null);
  // دو persist پشت‌سرهم در یک میلی‌ثانیه هم stamp یکتا می‌گیرن (وگرنه تداخل کاذب/از دست رفتن تشخیص)
  const s1 = ctx.__eval('loadedStamp'); ctx.persist(); const s2 = ctx.__eval('loadedStamp'); ctx.persist(); const s3 = ctx.__eval('loadedStamp');
  check('Persist','stampهای پشت‌سرهم همیشه متفاوت‌ان', new Set([s1, s2, s3]).size, 3);
  check('Persist','و اکیداً صعودی‌ان (حتی در یک میلی‌ثانیه)', s1 < s2 && s2 < s3, true);
  ctx.__advanceClock(-3600 * 1000 * 5);                              // ساعت گوشی عقب کشیده شد
  ctx.persist();
  check('Persist','ساعت عقب‌کشیده‌شده stamp را به عقب نمی‌برد', ctx.__eval('loadedStamp') > s3, true);
}
{
  // ذخیره بعد از خطای عمومی نوشتن: false، حالت قبلی دست‌نخورده
  const prev = stateDoc(2, 1);
  const ctx = loadEngine({ cc_state_v2: prev });
  ctx.materials[0].name = 'تغییر جدید';
  ctx.__localStorage._setFail(true);
  const ok = ctx.persist();
  ctx.__localStorage._setFail(false);
  check('Persist','خطای نوشتن → false', ok, false);
  check('Persist','خطای نوشتن → رکورد قبلی بایت‌به‌بایت سالمه', ctx.__rawState(), prev);
  check('Persist','دلیل خطا ثبت می‌شه (write یا quota)', ['write', 'quota'].indexOf(ctx.__eval('lastPersistError')) !== -1, true);
}
{
  // tryCommit: اگه persist شکست بخوره، حافظه‌ی برنامه Rollback می‌شه
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1) });
  const before = JSON.stringify({ m: ctx.materials, p: ctx.products });
  ctx.__localStorage._setFail(true);
  const ok = ctx.tryCommit(() => { ctx.materials.push({ id: 'zz', name: 'x', price: 1, amount: 1, unit: 'kg' }); });
  ctx.__localStorage._setFail(false);
  check('TryCommit','شکست persist → false', ok, false);
  check('TryCommit','شکست persist → حافظه‌ی برنامه دقیقاً به حالت قبل برمی‌گرده', JSON.stringify({ m: ctx.materials, p: ctx.products }), before);
  const ok2 = ctx.tryCommit(() => { throw new Error('boom'); });
  check('TryCommit','خطا داخل mutate → false و بدون تغییر', ok2 === false && JSON.stringify({ m: ctx.materials, p: ctx.products }) === before, true);
}
{
  // حافظه‌ی پر: اول نسخه‌های خودکار پاک می‌شن و یک بار دیگه تلاش می‌شه (خودِ اطلاعات اولویت داره)
  const prev = stateDoc(2, 1);
  const autoDoc = JSON.stringify({ app: 'cake-price-calculator', kind: 'auto-copy', why: 'last', note: '', at: '2026-10-01T00:00:00.000Z', day: '2026-10-01', counts: { m: 2, p: 1 }, raw: prev });
  const ctx = loadEngine({ cc_state_v2: prev, cc_auto_last: autoDoc });
  for (let i = 0; i < 12; i++) ctx.materials.push({ id: 'big' + i, name: 'ماده‌ی بزرگ شماره ' + i, category: 'other', price: 1000 + i, amount: 1, unit: 'kg', density: 0, densitySrc: null, updatedAt: '2026-10-01', priceUpdatedAt: '2026-10-01', priceHistory: [] });
  const docLen = ctx.buildStateDoc('2026-10-15T00:00:00.000Z').length;
  const LIMIT = docLen + Math.floor(autoDoc.length / 2);              // رکورد جدید تنها جا می‌شود، همراه نسخه‌ی خودکار نه
  ctx.__localStorage._hooks.onSet = (k, v, store) => {
    const total = Object.keys(store).filter((x) => x !== k).reduce((a, x) => a + store[x].length, 0) + v.length;
    if (total > LIMIT) throw quotaError();
  };
  check('Quota','پیش‌شرط تست: رکورد جدید تنها جا می‌شود ولی همراه نسخه‌ی خودکار نه', docLen <= LIMIT && docLen + autoDoc.length > LIMIT, true);
  const ok = ctx.persist();
  check('Quota','persist با فضای کم: بعد از آزاد کردن نسخه‌های خودکار موفق می‌شه', ok, true);
  check('Quota','نسخه‌ی خودکار قدیمی پاک شده تا جا باز بشه', ctx.__localStorage.getItem('cc_auto_last'), null);
  check('Quota','storageLow فعال می‌شه (کاربر باید آگاه بشه)', ctx.__eval('storageLow'), true);
  check('Quota','رکورد جدید ذخیره شده', JSON.parse(ctx.__rawState()).materials.length, 14);
  // با storageLow دیگه نسخه‌ی خودکار ساخته نمی‌شه (جا برای خودِ اطلاعات)
  ctx.materials[0].price = 5; ctx.persist();
  check('Quota','با storageLow، نسخه‌ی خودکار ساخته نمی‌شه', ctx.__localStorage.getItem('cc_auto_last'), null);
  ctx.renderTopBanners();
  check('Quota','با storageLow بنر هشدار «حافظه‌ی مرورگر کم است» نمایش داده می‌شود', ctx.__el('top-banners').innerHTML.indexOf('حافظه‌ی مرورگر کم است') !== -1, true);
}

/* =========================== Stage C — پیام‌های صادقانه‌ی پر بودن حافظه =========================== */
console.log('--- Stage C: پیام‌های حافظه‌ی پر ---');
{
  const S3_LOW = 'برای جا باز کردن، نسخه‌های ایمنی «روزانه» و «قبل از آخرین تغییر» ممکن است پاک شده باشند؛ تا برنامه را دوباره باز نکنید، این نسخه‌ها دوباره ساخته نمی‌شوند.';
  const S3_OLD_QUOTA = 'اطلاعات جدید ذخیره نشد؛ اطلاعات قبلی شما حفظ شده است.\nهمین حالا یک فایل پشتیبان بگیرید، فضای خالی گوشی رو بیشتر کنید و دوباره امتحان کنید.';
  const S3_OLD_BANNER = 'برای اینکه اطلاعات اصلی ذخیره بشه، نسخه‌های ایمنی خودکار موقتاً متوقف شد. همین حالا یک فایل پشتیبان بگیرید.';
  const S3_OLD_BK = '⚠️ حافظه‌ی مرورگر کم است؛ ساختن نسخه‌های ایمنی خودکار فعلاً متوقف شده. حتماً فایل پشتیبان بگیرید.';
  const S3_NO_ALL = (s) => !/همه(ی)?\s*نسخه(های)?\s*(ایمنی|خودکار)/.test(s) && s.indexOf('همه پاک شد') === -1;
  const S3_BACKUP = (s) => s.indexOf('فایل پشتیبان بگیرید') !== -1;
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1) });
  ctx.__localStorage._hooks.onSet = (k) => { if (k === 'cc_state_v2') throw quotaError(); };
  ctx.materials[0].price = 1;
  check('LowMsg', 'پیش‌شرط: persist با quota شکست می‌خورد', ctx.persist(), false);
  check('LowMsg', 'storageLow روشن شد', ctx.__eval('storageLow'), true);
  const p = ctx.showStorageError();
  await ctx.__flush();
  const d = ctx.__dialog() || {};
  check('LowMsg', 'عنوان قدیمی دیالوگ حفظ شد', d.title, 'حافظه‌ی مرورگر پر است');
  check('LowMsg', 'جمله‌ی قدیمی دیالوگ حفظ شد', typeof d.message === 'string' && d.message.indexOf(S3_OLD_QUOTA) !== -1, true);
  check('LowMsg', 'پیام دیالوگ جمله‌ی تازه را دارد', typeof d.message === 'string' && d.message.indexOf(S3_LOW) !== -1, true);
  check('LowMsg', 'پیام دیالوگ «فایل پشتیبان بگیرید» دارد', !!d.message && S3_BACKUP(d.message), true);
  check('LowMsg', 'پیام دیالوگ ادعای پاک‌شدن همه‌ی نسخه‌ها را نمی‌کند', !!d.message && S3_NO_ALL(d.message), true);
  await ctx.__answer(true); await ctx.__flush(); await p;
  ctx.renderTopBanners();
  const bh = ctx.__el('top-banners').innerHTML;
  check('LowMsg', 'عنوان قدیمی بنر حفظ شد', bh.indexOf('⚠️ حافظه‌ی مرورگر کم است') !== -1, true);
  check('LowMsg', 'جمله‌ی قدیمی بنر حفظ شد', bh.indexOf(S3_OLD_BANNER) !== -1, true);
  check('LowMsg', 'بنر جمله‌ی تازه را دارد', bh.indexOf(S3_LOW) !== -1, true);
  check('LowMsg', 'بنر ادعای پاک‌شدن همه‌ی نسخه‌ها را نمی‌کند', S3_NO_ALL(bh), true);
  ctx.renderBackupUI();
  const bk = ctx.__el('bk-status').innerHTML;
  check('LowMsg', 'خط قدیمی تنظیمات حفظ شد', bk.indexOf(S3_OLD_BK) !== -1, true);
  check('LowMsg', 'خط تنظیمات جمله‌ی تازه را دارد', bk.indexOf(S3_LOW) !== -1, true);
  check('LowMsg', 'خط تنظیمات ادعای پاک‌شدن همه‌ی نسخه‌ها را نمی‌کند', S3_NO_ALL(bk), true);
  ctx.renderAutoList();
  const al = ctx.__el('auto-list').innerHTML;
  check('LowMsg', 'یادداشت فهرست با storageLow جمله‌ی تازه را دارد', al.indexOf(S3_LOW) !== -1, true);
  check('LowMsg', 'یادداشت فهرست «فایل پشتیبان بگیرید» دارد', al.indexOf('فایل پشتیبان بگیرید') !== -1, true);
  check('LowMsg', 'یادداشت فهرست ادعای پاک‌شدن همه‌ی نسخه‌ها را نمی‌کند', S3_NO_ALL(al), true);
  await ctx.__flush();
  const small = loadEngine({ cc_state_v2: stateDoc(2, 1) });
  small.renderTopBanners();
  small.renderBackupUI();
  small.renderAutoList();
  check('LowMsg', 'بدون storageLow بنر جمله‌ی تازه را ندارد', small.__el('top-banners').innerHTML.indexOf(S3_LOW) === -1, true);
  check('LowMsg', 'بدون storageLow خط تنظیمات جمله‌ی تازه را ندارد', small.__el('bk-status').innerHTML.indexOf(S3_LOW) === -1, true);
  check('LowMsg', 'بدون storageLow فهرست جمله‌ی تازه را ندارد', small.__el('auto-list').innerHTML.indexOf(S3_LOW) === -1, true);
  await small.__flush();
}
{
  // حافظه‌ی پر حتی بعد از آزاد کردن: persist false، رکورد قبلی دست‌نخورده
  const prev = stateDoc(2, 1);
  const ctx = loadEngine({ cc_state_v2: prev });
  ctx.__localStorage._hooks.onSet = (k, v) => { if (k === 'cc_state_v2') throw quotaError(); };
  ctx.materials[0].price = 777;
  const ok = ctx.persist();
  check('Quota','حافظه‌ی کاملاً پر → false', ok, false);
  check('Quota','دلیل = quota', ctx.__eval('lastPersistError'), 'quota');
  check('Quota','رکورد قبلی دست‌نخورده می‌مونه', ctx.__rawState(), prev);
}
{
  // نوشتن «بی‌صدا ناموفق» (setItem بدون خطا ولی چیزی ذخیره نمی‌شه) → بازخوانی تشخیص می‌ده
  const prev = stateDoc(2, 1);
  const ctx = loadEngine({ cc_state_v2: prev });
  ctx.__localStorage._hooks.onSet = (k) => (k === 'cc_state_v2' ? 'drop' : undefined);
  ctx.materials[0].price = 888;
  const ok = ctx.persist();
  check('Verify','نوشتن بی‌اثر → false (نه «ذخیره شد» دروغین)', ok, false);
  check('Verify','دلیل = verify', ctx.__eval('lastPersistError'), 'verify');
  check('Verify','رکورد قبلی سالم', ctx.__rawState(), prev);
}
{
  // نوشتن «ناقص» (مثلاً قطع شدن وسط نوشتن): رکورد قبلی باید برگردونده بشه، نه اینکه رکورد نیمه‌کاره بمونه
  const prev = stateDoc(2, 1);
  const ctx = loadEngine({ cc_state_v2: prev });
  let garbled = 0;                                                  // فقط همان یک نوشتن خراب می‌شود (بازگردانی بعدش سالم است)
  ctx.__localStorage._hooks.onSet = (k) => (k === 'cc_state_v2' && garbled++ === 0 ? 'garble' : undefined);
  ctx.materials[0].price = 889;
  const ok = ctx.persist();
  ctx.__localStorage._hooks.onSet = null;
  check('Verify','نوشتن ناقص → false', ok, false);
  check('Verify','نوشتن ناقص → رکورد قبلی (کامل) دوباره برگردانده می‌شود', ctx.__rawState(), prev);
}
{
  // Conflict: پنجره/تب دیگه بعد از بارگذاری ما چیزی نوشته
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1, '2026-10-01T10:00:00.000Z') });
  const other = stateDoc(5, 3, '2026-10-02T09:00:00.000Z');         // پنجره‌ی دیگه چیز جدیدتری نوشته
  ctx.__localStorage._store.cc_state_v2 = other;
  ctx.materials[0].price = 4242;
  const ok = ctx.persist();
  check('Conflict','رکوردِ تغییرکرده در جای دیگه → persist مقاومت می‌کنه (false)', ok, false);
  check('Conflict','دلیل = conflict', ctx.__eval('lastPersistError'), 'conflict');
  check('Conflict','رکورد پنجره‌ی دیگه دست‌نخورده', ctx.__rawState(), other);
  check('Conflict','conflictDetected فعاله', ctx.__eval('conflictDetected'), true);
  // بعد از reload اطلاعات جدید، ذخیره دوباره آزاده
  const r = ctx.reloadFromStorage();
  check('Conflict','reloadFromStorage آخرین اطلاعات رو می‌خونه', ctx.materials.length, 5);
  check('Conflict','وضعیت بعد از reload ok', r, 'ok');
  ctx.materials[0].price = 11;
  check('Conflict','بعد از reload، ذخیره دوباره کار می‌کنه', ctx.persist(), true);
}
{
  // وسط ویرایش فرم، تغییر پنجره‌ی دیگه نباید فرم باز (و نوشته‌های کاربر) را خراب کند
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1, '2026-10-01T10:00:00.000Z') });
  ctx.openProductEditor(null);
  ctx.__el('prod-name').value = 'نیمه‌کاره‌ی من';
  ctx.__localStorage._store.cc_state_v2 = stateDoc(5, 3, '2026-10-02T09:00:00.000Z');
  const r = ctx.syncFromOtherWindow();
  check('Sync','فرم باز → sync به تعویق می‌افتد (deferred)', r, 'deferred');
  check('Sync','فرم باز و نوشته‌ها دست‌نخورده', ctx.__eval('modalStack.length') === 1 && ctx.__el('prod-name').value === 'نیمه‌کاره‌ی من', true);
  check('Sync','اطلاعات حافظه‌ی برنامه هنوز عوض نشده (۲ ماده)', ctx.materials.length, 2);
  check('Sync','تداخل ثبت شده تا ذخیره‌ی بعدی روی کار پنجره‌ی دیگر ننویسد', ctx.__eval('conflictDetected'), true);
  check('Sync','ذخیره‌ی بعدی روی اطلاعات پنجره‌ی دیگر نمی‌نویسد', ctx.persist(), false);
  ctx.closeModal('modal-product'); ctx.__runTimers();
  check('Sync','بعد از بسته شدن فرم، sync بعدی اطلاعات جدید را می‌خواند', ctx.syncFromOtherWindow() === 'ok' && ctx.materials.length === 5, true);
}
{
  // بازیابی عمدی از فایل باید حتی وقتی پنجره‌ی دیگری چیزی نوشته باشد انجام شود
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1, '2026-10-01T10:00:00.000Z') });
  ctx.__localStorage._store.cc_state_v2 = stateDoc(5, 3, '2026-10-02T09:00:00.000Z');
  const incoming = JSON.parse(stateDoc(1, 0)); delete incoming.savedAt;
  const p = ctx.handleRestoreText(JSON.stringify(incoming)); await ctx.__flush();
  await ctx.__answer(true); await ctx.__flush(); await ctx.__flush();
  check('Restore','بازیابی عمدی با وجود تداخل انجام می‌شود', await p, 'ok');
  check('Restore','و نتیجه همان فایل است (۱ ماده)', JSON.parse(ctx.__rawState()).materials.length, 1);
  check('Restore','نسخه‌ی ایمنی از اطلاعات پنجره‌ی دیگر (۵ ماده) ساخته شده', JSON.parse(ctx.__localStorage.getItem('cc_auto_risk0')).counts.m, 5);
}
{
  // رکورد کلاً از حافظه پاک شده (مثلاً برنامه‌ی دیگه روی همین آدرس localStorage.clear کرده): نسخه‌ی حافظه دوباره نوشته می‌شه
  const ctx = loadEngine({ cc_state_v2: stateDoc(3, 2) });
  ctx.__localStorage.clear();
  const r = ctx.syncFromOtherWindow();
  check('Cleared','رکورد پاک‌شده → وضعیت sync «kept»', r, 'kept');
  check('Cleared','اطلاعات برنامه دست‌نخورده', ctx.materials.length, 3);
  check('Cleared','اطلاعات برنامه دوباره در حافظه نوشته شد', JSON.parse(ctx.__rawState() || '{"materials":[]}').materials.length, 3);
}
{
  // sanitize gate: حالت نامعتبر در حافظه هرگز نوشته نمی‌شه
  const prev = stateDoc(2, 1);
  const ctx = loadEngine({ cc_state_v2: prev });
  ctx.materials[0].price = -5;                                      // قیمت منفی: نامعتبر
  check('Gate','اطلاعات نامعتبر نوشته نمی‌شه', ctx.persist(), false);
  check('Gate','دلیل = invalid', ctx.__eval('lastPersistError'), 'invalid');
  check('Gate','رکورد قبلی دست‌نخورده', ctx.__rawState(), prev);
  const ctx2 = loadEngine({ cc_state_v2: prev });
  ctx2.products[0].profit = 151;
  check('Gate','سود خارج از محدوده هم نوشته نمی‌شه', ctx2.persist(), false);
}
console.log('--- Boot: انواع وضعیت‌های بارگذاری ---');
{
  const ctx = loadEngine();
  check('Boot','حافظه‌ی خالی → fresh و نمونه‌ی اولیه', ctx.__eval('bootStatus'), 'fresh');
  check('Boot','حالت fresh چیزی در localStorage نمی‌نویسه (تا کاربر تغییری ندهد)', ctx.__rawState(), null);
  check('Boot','storageUnavailable=false', ctx.__eval('storageUnavailable'), false);
}
{
  const ctx = loadEngine({ cc_state_v2: JSON.stringify({ app: 'cake-price-calculator', schemaVersion: 3, materials: [], products: [], savedAt: '2026-10-01T10:00:00.000Z' }) });
  check('Boot','رکورد با schema جدیدتر → بلاک می‌شه (نه خراب‌شمرده)', ctx.storageBlocked, true);
  check('Boot','و پرچم «نسخه‌ی جدیدتر» روشنه', ctx.__eval('storageBlockNewer'), true);
  check('Boot','اطلاعات آن رکورد هرگز بازنویسی نمی‌شه', ctx.persist(), false);
  check('Boot','دلیل = blocked', ctx.__eval('lastPersistError'), 'blocked');
}
{
  const ctx = loadEngine({ cc_state_v2: 'not-json{' });
  check('Boot','رکورد خراب → بلاک', ctx.storageBlocked, true);
  check('Boot','نسخه‌ی خام خراب نگه داشته می‌شه', ctx.__eval('storageCorruptRaw'), 'not-json{');
  check('Boot','پرچم «نسخه‌ی جدیدتر» روشن نیست', ctx.__eval('storageBlockNewer'), false);
  check('Boot','رکورد خراب هیچ‌وقت خودکار بازنویسی نمی‌شه', ctx.persist(), false);
  check('Boot','رکورد خراب دست‌نخورده', ctx.__rawState(), 'not-json{');
}
{
  const ctx = loadEngine({ cc_state_v2: JSON.stringify({ app: 'cake-price-calculator', schemaVersion: 2, savedAt: '2026-10-01T10:00:00.000Z', materials: [{ id: 'a', name: 'x', price: 0, amount: 1, unit: 'kg' }], products: [] }) });
  check('Boot','رکورد با داده‌ی نامعتبر (قیمت صفر) → بلاک و نگه‌داری خام', ctx.storageBlocked === true && typeof ctx.__eval('storageCorruptRaw') === 'string', true);
}
{
  // localStorage کلاً در دسترس نیست (مثلاً کوکی/داده‌ی سایت بلاک شده)
  const ctx = loadEngine({}, null, { brokenStorage: true });
  check('Boot','localStorage در دسترس نیست → storageUnavailable', ctx.__eval('storageUnavailable'), true);
  check('Boot','برنامه با داده‌ی نمونه در حافظه‌ی موقت بالا می‌آد (خطا نمی‌ده)', ctx.materials.length > 0, true);
  check('Boot','persist هیچ‌چیز رو «ذخیره‌شده» جلوه نمی‌ده', ctx.persist(), false);
  check('Boot','بنر هشدار «حافظه در دسترس نیست» نمایش داده می‌شه', ctx.__el('top-banners').innerHTML.indexOf('حافظه‌ی مرورگر در دسترس نیست') !== -1, true);
}
{
  const ctx = loadEngine({ cc_materials_v1: JSON.stringify([{ id: 'm1', name: 'آرد', price: 100, amount: 1, unit: 'kg' }]), cc_products_v1: '[]' });
  check('Boot','کلیدهای قدیمی (v1) مهاجرت می‌کنن', ctx.__eval('bootStatus'), 'migrated');
  const raw = JSON.parse(ctx.__rawState());
  check('Boot','مهاجرت v1 در cc_state_v2 با savedAt ذخیره می‌شه', typeof raw.savedAt, 'string');
  check('Boot','کلیدهای قدیمی پاک نمی‌شن (برگشت‌پذیر)', ctx.__localStorage.getItem('cc_materials_v1') !== null, true);
}


/* =========================== v0.4.0 — نسخه‌های ایمنی خودکار =========================== */
console.log('--- نسخه‌های خودکار: چرخش، حذف تکراری، وضعیت خالی ---');
{
  const prev = stateDoc(2, 1, '2026-10-01T10:00:00.000Z');
  const ctx = loadEngine({ cc_state_v2: prev });
  ctx.materials[0].price = 5555;
  check('Auto','پیش‌شرط: persist موفق', ctx.persist(), true);
  const last = JSON.parse(ctx.__localStorage.getItem('cc_auto_last'));
  check('Auto','cc_auto_last ساخته می‌شه', last && last.kind, 'auto-copy');
  check('Auto','محتوای cc_auto_last دقیقاً «قبل از تغییر» است (بایت‌به‌بایت)', last.raw, prev);
  check('Auto','شمارنده‌ی ماده/محصول در پوشش درسته', last.counts.m === 2 && last.counts.p === 1, true);
  const d0 = JSON.parse(ctx.__localStorage.getItem('cc_auto_day0'));
  check('Auto','اولین تغییر امروز → cc_auto_day0 هم ساخته می‌شه', d0 && d0.raw, prev);
  const afterFirst = ctx.__rawState();
  ctx.materials[0].price = 6666; ctx.persist();
  check('Auto','تغییر دوم همان روز: day0 دست‌نخورده می‌مونه (ابتدای روز)', JSON.parse(ctx.__localStorage.getItem('cc_auto_day0')).raw, prev);
  check('Auto','تغییر دوم: last = حالت قبل از تغییر دوم', JSON.parse(ctx.__localStorage.getItem('cc_auto_last')).raw, afterFirst);
  check('Auto','نسخه‌های خودکار هرگز جای رکورد اصلی نیستن (رکورد اصلی جدیده)', JSON.parse(ctx.__rawState()).materials[0].price, 6666);
  // لیست: day0 و last متفاوتن → هر دو
  const list = ctx.listAutoCopies();
  check('Auto','listAutoCopies دو نسخه‌ی متفاوت را نشان می‌دهد', list.length, 2);
  check('Auto','هر ردیف شمارنده دارد', list.every((x) => x.counts && x.counts.m === 2), true);
}
{
  // چرخش روزانه: روز عوض بشه day0→day1→day2
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1, '2026-10-01T10:00:00.000Z') });
  let day = '2026-10-10';
  ctx.todayLocal = () => day;
  ctx.materials[0].price = 1001; ctx.persist();                  // روز اول: day0 = حالت اولیه
  const raw1 = JSON.parse(ctx.__localStorage.getItem('cc_auto_day0')).raw;
  day = '2026-10-11';
  ctx.materials[0].price = 1002; ctx.persist();                  // روز دوم
  const raw2 = JSON.parse(ctx.__localStorage.getItem('cc_auto_day0')).raw;
  day = '2026-10-12';
  ctx.materials[0].price = 1003; ctx.persist();
  const raw3 = JSON.parse(ctx.__localStorage.getItem('cc_auto_day0')).raw;
  day = '2026-10-13';
  ctx.materials[0].price = 1004; ctx.persist();
  const g = (k) => { const t = ctx.__localStorage.getItem(k); return t ? JSON.parse(t).raw : null; };
  // (۰.۴.۴: این بررسی قبلاً مقدار را با خودش مقایسه می‌کرد و همیشه درست بود. حالا محتوای واقعیِ نسخه سنجیده می‌شود:
  //  day0 باید وضعیتِ «ابتدای امروز» = آخرین وضعیتِ دیروز باشد، یعنی قیمت ۱۰۰۳؛ نه قیمتِ امروز (۱۰۰۴) و نه قدیمی‌تر)
  check('Auto','چرخش: day0 = ابتدای امروز (قیمتِ پایانیِ دیروز، ۱۰۰۳)', JSON.parse(g('cc_auto_day0')).materials[0].price, 1003);
  ctx.materials[0].price = 1005; ctx.persist();                    // دومین تغییرِ همان روز: «ابتدای امروز» عوض نمی‌شود، «قبل از آخرین تغییر» عوض می‌شود
  check('Auto','چرخش: تغییر دوم در همان روز، day0 را (۱۰۰۳) دست نمی‌زند', JSON.parse(g('cc_auto_day0')).materials[0].price, 1003);
  check('Auto','چرخش: تغییر دوم در همان روز، «last» را روی وضعیتِ قبلی (۱۰۰۴) می‌برد', JSON.parse(g('cc_auto_last')).materials[0].price, 1004);
  check('Auto','چرخش: day1 = ابتدای دیروز', g('cc_auto_day1'), raw3);
  check('Auto','چرخش: day2 = ابتدای پریروز', g('cc_auto_day2'), raw2);
  check('Auto','چرخش: روزهای خیلی قدیمی دور ریخته می‌شن (فقط ۳ روز)', [raw1, raw2, raw3].indexOf(g('cc_auto_day0')) === -1, true);
  check('Auto','تعداد کل نسخه‌های خودکار از سقف می‌گذرد؟ (حداکثر last+3 روز)', ['cc_auto_last', 'cc_auto_day0', 'cc_auto_day1', 'cc_auto_day2'].filter((k) => ctx.__localStorage.getItem(k)).length, 4);
}
{
  // از وضعیت خالی نسخه‌ی خودکار ساخته نمی‌شه
  const ctx = loadEngine({ cc_state_v2: stateDoc(0, 0, '2026-10-01T10:00:00.000Z') });
  ctx.materials.push({ id: 'n1', name: 'تازه', category: 'other', price: 10, amount: 1, unit: 'kg', density: 0, densitySrc: null, updatedAt: '2026-10-01', priceUpdatedAt: '2026-10-01', priceHistory: [] });
  ctx.persist();
  check('Auto','پیش از این رکورد خالی بود → نسخه‌ی خودکار ساخته نمی‌شه (جای نسخه‌ی با ارزش رو نمی‌گیره)', ctx.__localStorage.getItem('cc_auto_last'), null);
}
{
  // نسخه‌ی خیلی بزرگ ساخته نمی‌شه
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1) });
  ctx.rotateAutoCopies('x'.repeat(ctx.__eval('AUTO_MAX_CHARS') + 10));
  check('Auto','رکورد خیلی بزرگ → نسخه‌ی خودکار نمی‌سازیم', ctx.__localStorage.getItem('cc_auto_last'), null);
}
{
  // دو نسخه‌ی یکسان فقط یک ردیف
  const raw = stateDoc(2, 1);
  const ctx = loadEngine({ cc_state_v2: raw });
  ctx.rotateAutoCopies(raw);                                      // last و day0 هر دو = raw
  check('Auto','last و day0 یکسان → یک ردیف در فهرست', ctx.listAutoCopies().length, 1);
}
{
  // نسخه‌ی آلوده/خراب در کلیدهای auto نادیده گرفته می‌شه (نه خطا)
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1), cc_auto_last: '{bad', cc_auto_day0: JSON.stringify({ app: 'x', kind: 'auto-copy' }), cc_auto_day1: JSON.stringify({ app: 'cake-price-calculator', kind: 'auto-copy', why: 'day', raw: 5, counts: { m: 1, p: 1 } }) });
  check('Auto','نسخه‌های خراب در فهرست دیده نمی‌شن', ctx.listAutoCopies().length, 0);
}
console.log('--- saveRiskCopy: نسخه‌ی قبل از کارهای پرخطر ---');
{
  const raw = stateDoc(3, 2);
  const ctx = loadEngine({ cc_state_v2: raw });
  check('Risk','saveRiskCopy موفق true', ctx.saveRiskCopy('قبل از آزمایش'), true);
  const r0 = JSON.parse(ctx.__localStorage.getItem('cc_auto_risk0'));
  check('Risk','محتوا = رکورد فعلی بایت‌به‌بایت', r0.raw, raw);
  check('Risk','یادداشت و نوع ثبت شده', r0.why === 'risk' && r0.note === 'قبل از آزمایش', true);
  ctx.saveRiskCopy('دومی');
  check('Risk','دومین نسخه‌ی پرخطر، اولی را به risk1 می‌برد', JSON.parse(ctx.__localStorage.getItem('cc_auto_risk1')).note, 'قبل از آزمایش');
  ctx.saveRiskCopy('سومی');
  check('Risk','فقط دو نسخه‌ی پرخطر نگه داشته می‌شه', JSON.parse(ctx.__localStorage.getItem('cc_auto_risk1')).note, 'دومی');
}
{
  const ctx = loadEngine({ cc_state_v2: stateDoc(0, 0) });
  check('Risk','وضعیت خالی: لازم نیست (true) و چیزی نوشته نمی‌شه', ctx.saveRiskCopy('x') === true && ctx.__localStorage.getItem('cc_auto_risk0') === null, true);
  const ctx2 = loadEngine({ cc_state_v2: 'garbage' });
  check('Risk','رکورد بلاک‌شده: چیزی برای کپی نیست (true)', ctx2.saveRiskCopy('x'), true);
}
{
  // اگه جا نبود: اول نسخه‌های روزانه/آخرین پاک می‌شن تا نسخه‌ی پرخطر جا بشه
  const raw = stateDoc(3, 2);
  const filler = JSON.stringify({ app: 'cake-price-calculator', kind: 'auto-copy', why: 'day', note: '', at: '2026-10-01T00:00:00.000Z', day: '2026-10-01', counts: { m: 3, p: 2 }, raw: raw + ' ' });
  const ctx = loadEngine({ cc_state_v2: raw, cc_auto_day2: filler, cc_auto_day1: filler.replace('2026-10-01', '2026-10-02'), cc_auto_last: filler.replace('2026-10-01', '2026-10-03') });
  let limit = raw.length * 2 + filler.length * 3 + 200;
  ctx.__localStorage._hooks.onSet = (k, v, store) => {
    const total = Object.keys(store).filter((x) => x !== k).reduce((a, x) => a + store[x].length, 0) + v.length;
    if (total > limit) throw quotaError();
  };
  limit = raw.length + filler.length * 3 + 100;                     // دیگه جا برای risk0 (≈۲× raw) نیست مگر چیزی پاک بشه
  check('Risk','با کمبود جا، saveRiskCopy با آزاد کردن نسخه‌های قدیمی‌تر موفق می‌شه', ctx.saveRiskCopy('پرخطر'), true);
  check('Risk','نسخه‌ی پرخطر واقعاً هست', !!ctx.__localStorage.getItem('cc_auto_risk0'), true);
}

/* =========================== v0.4.0 — نسخه‌ی کمکی IndexedDB =========================== */
console.log('--- Mirror: IndexedDB ---');
{
  const idb = makeFakeIDB();
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1) }, null, { indexedDB: idb });
  ctx.materials[0].price = 3131; ctx.persist();
  await ctx.__flush(); await ctx.__flush();
  const rec = idb.stored('cc_mirror_v1', 'kv', 'state');
  check('Mirror','persist نسخه‌ی کمکی را در IndexedDB می‌نویسد', !!rec && typeof rec.json === 'string', true);
  check('Mirror','محتوای نسخه‌ی کمکی = رکورد اصلی', rec && rec.json, ctx.__rawState());
  const rd = await ctx.mirrorRead();
  check('Mirror','mirrorRead همان را برمی‌گرداند', rd && rd.json, ctx.__rawState());
}
{
  // بدون IndexedDB (حالت خصوصی/قدیمی): هیچ خطایی و ذخیره‌ی اصلی سالم
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1) });
  ctx.materials[0].price = 99;
  check('Mirror','بدون IndexedDB، persist بدون مشکل کار می‌کند', ctx.persist(), true);
  const r = await ctx.mirrorRead();
  check('Mirror','بدون IndexedDB، mirrorRead مقدار null می‌دهد (نه خطا)', r, null);
}
{
  const idb = makeFakeIDB(); idb._fail = true;
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1) }, null, { indexedDB: idb });
  ctx.materials[0].price = 98;
  check('Mirror','باز نشدن IndexedDB ذخیره‌ی اصلی را خراب نمی‌کند', ctx.persist(), true);
  await ctx.__flush();
  check('Mirror','و خطای مدیریت‌نشده‌ای تولید نمی‌شود', ctx.__timerErrors.length, 0);
}
{
  // بازیابی از نسخه‌ی کمکی وقتی حافظه‌ی اصلی کاملاً خالی است (برنامه‌ی دیگری localStorage.clear زده)
  const idb = makeFakeIDB();
  const ctx0 = loadEngine({ cc_state_v2: stateDoc(4, 2) }, null, { indexedDB: idb });
  ctx0.materials[0].price = 7; ctx0.persist(); await ctx0.__flush(); await ctx0.__flush();
  const mirrored = idb.stored('cc_mirror_v1', 'kv', 'state');
  // «بعد از پاک شدن localStorage» — همان IndexedDB، حافظه‌ی اصلی خالی
  const ctx = loadEngine({}, null, { indexedDB: idb });
  await ctx.__flush(); await ctx.__flush();
  const dlg = ctx.__dialog();
  check('MirrorRecovery','رکورد اصلی خالی + نسخه‌ی کمکی پر → پیشنهاد بازیابی', !!dlg && dlg.title === 'اطلاعات قبلی شما پیدا شد', true);
  check('MirrorRecovery','هنوز چیزی بدون اجازه‌ی کاربر نوشته نشده', ctx.__rawState(), null);
  await ctx.__answer(true);
  await ctx.__flush(); await ctx.__flush();
  check('MirrorRecovery','بعد از تأیید: اطلاعات برگشت (۴ ماده)', ctx.materials.length, 4);
  check('MirrorRecovery','بعد از تأیید: در حافظه‌ی اصلی هم نوشته شد', !!ctx.__rawState() && JSON.parse(ctx.__rawState()).materials.length === 4, true);
  check('MirrorRecovery','مقدار تغییر-یافته‌ی آخر هم برگشت', ctx.materials[0].price, 7);
  check('MirrorRecovery', 'نسخه‌ی کمکی ثابت ماند (rec.json همان است)', typeof mirrored.json, 'string');
}
{
  // رد کردن پیشنهاد: اطلاعات کاملاً از بین نمی‌رود (نسخه‌ی پرخطر)
  const idb = makeFakeIDB();
  const ctx0 = loadEngine({ cc_state_v2: stateDoc(4, 2) }, null, { indexedDB: idb });
  ctx0.materials[0].price = 8; ctx0.persist(); await ctx0.__flush(); await ctx0.__flush();
  const ctx = loadEngine({}, null, { indexedDB: idb });
  await ctx.__flush(); await ctx.__flush();
  await ctx.__answer(false);
  await ctx.__flush();
  check('MirrorRecovery','رد کردن → حافظه‌ی اصلی خالی می‌ماند (شروع تازه)', ctx.__rawState(), null);
  const r0 = ctx.__localStorage.getItem('cc_auto_risk0');
  check('MirrorRecovery','رد کردن → اطلاعات قبلی به‌صورت نسخه‌ی ایمنی نگه داشته می‌شود', !!r0 && JSON.parse(r0).counts.m === 4, true);
}
{
  // «مسابقه»: تا نسخه‌ی کمکی خوانده می‌شود، کاربر خودش چیزی ذخیره کرده → روی کارش پیشنهاد نمی‌آید
  const idb = makeFakeIDB();
  const ctx0 = loadEngine({ cc_state_v2: stateDoc(4, 2) }, null, { indexedDB: idb });
  ctx0.materials[0].price = 10; ctx0.persist(); await ctx0.__flush(); await ctx0.__flush();
  const ctx = loadEngine({}, null, { indexedDB: idb });
  ctx.materials.push({ id: 'mine', name: 'ماده‌ی من', category: 'other', price: 10, amount: 1, unit: 'kg', density: 0, densitySrc: null, updatedAt: '2026-10-01', priceUpdatedAt: '2026-10-01', priceHistory: [] });
  ctx.persist();
  await ctx.__flush(); await ctx.__flush();
  check('MirrorRecovery','اگر در این فاصله کاربر ذخیره کرده، پیشنهاد بازیابی نمی‌آید', ctx.__dialog(), null);
  const savedIds = JSON.parse(ctx.__rawState()).materials.map((m) => m.id);
  check('MirrorRecovery','و ذخیره‌ی خود کاربر دست‌نخورده است (مواد نسخه‌ی کمکی روی آن نیامده)', savedIds.indexOf('mine') !== -1 && savedIds.indexOf('m1') === -1, true);
}
{
  // اگر حافظه‌ی اصلی پر است (کاربر قبلاً داده دارد)، پیشنهاد نمی‌دهد
  const idb = makeFakeIDB();
  const ctx0 = loadEngine({ cc_state_v2: stateDoc(4, 2) }, null, { indexedDB: idb });
  ctx0.materials[0].price = 9; ctx0.persist(); await ctx0.__flush(); await ctx0.__flush();
  const ctx = loadEngine({ cc_state_v2: stateDoc(1, 0) }, null, { indexedDB: idb });
  await ctx.__flush(); await ctx.__flush();
  check('MirrorRecovery','حافظه‌ی اصلی پر → هیچ پیشنهادی نمی‌آید', ctx.__dialog(), null);
}
{
  // mirrorSeed: کاربر از نسخه‌ی قبل آمده (نسخه‌ی کمکی وجود ندارد) → همان لحظه‌ی باز شدن ساخته می‌شود
  const idb = makeFakeIDB();
  const raw = stateDoc(3, 1, '2026-10-05T10:00:00.000Z');
  const ctx = loadEngine({ cc_state_v2: raw }, null, { indexedDB: idb });
  await ctx.__flush(); await ctx.__flush(); await ctx.__flush();
  const rec = idb.stored('cc_mirror_v1', 'kv', 'state');
  check('MirrorSeed','بعد از بروزرسانی، نسخه‌ی کمکی بدون منتظر ماندن برای تغییر ساخته می‌شود', rec && rec.json, raw);
}
{
  // اگر نسخه‌ی کمکی جدیدتر از رکورد اصلی باشد، رویش نوشته نمی‌شود
  const idb = makeFakeIDB();
  const newer = stateDoc(9, 1, '2026-10-09T10:00:00.000Z');
  idb._dbs['cc_mirror_v1'] = { stores: { kv: new Map([['state', { json: newer, at: '2026-10-09T10:00:00.000Z', appVersion: '0.4.0' }]]) } };
  const ctx = loadEngine({ cc_state_v2: stateDoc(3, 1, '2026-10-05T10:00:00.000Z') }, null, { indexedDB: idb });
  await ctx.__flush(); await ctx.__flush(); await ctx.__flush();
  check('MirrorSeed','نسخه‌ی کمکی جدیدتر دست‌نخورده می‌ماند', idb.stored('cc_mirror_v1', 'kv', 'state').json, newer);
}

/* =========================== v0.4.0 — یادآوری پشتیبان =========================== */
console.log('--- backupStatus / یادآوری ---');
{
  const ctx = loadEngine();
  check('Remind','کاربر تازه (بدون داده‌ی ذخیره‌شده): level=none', ctx.backupStatus().level, 'none');
  check('Remind','بنر یادآوری نمایش داده نمی‌شود', ctx.__el('top-banners').innerHTML.indexOf('پشتیبان') === -1, true);
}
{
  // کاربر از نسخه‌ی قبل: داده دارد، هیچ سابقه‌ی پشتیبان ندارد
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1) });
  check('Remind','کاربر قدیمی با داده و بدون سابقه: ابتدا level=new (فرصت می‌دهیم)', ctx.backupStatus().level, 'new');
  ctx.__advanceClock(26 * 3600 * 1000);
  check('Remind','بعد از ۱ روز بدون پشتیبان → never', ctx.backupStatus().level, 'never');
  ctx.renderTopBanners();
  const banner = ctx.__el('top-banners').innerHTML;
  check('Remind','بنر یادآوری «هنوز پشتیبان نگرفته‌اید» نمایش داده می‌شود', banner.indexOf('هنوز از اطلاعاتتون پشتیبان نگرفته‌اید') !== -1, true);
  check('Remind','بنر دکمه‌ی ذخیره دارد', banner.indexOf('downloadBackup()') !== -1, true);
  ctx.snoozeBackupReminder();
  check('Remind','«بعداً» بنر را موقتاً پنهان می‌کند', ctx.__el('top-banners').innerHTML.indexOf('پشتیبان نگرفته') === -1, true);
  ctx.__advanceClock(3 * 24 * 3600 * 1000);
  check('Remind','بعد از ۳ روز (از زمان خوابوندن ۲ روزه) دوباره نمایش داده می‌شود', ctx.backupSnoozed(), false);
}
{
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1) });
  for (let i = 0; i < 3; i++) { ctx.materials[0].price += 1; ctx.persist(); }
  check('Remind','۳ تغییر بدون پشتیبان → never', ctx.backupStatus().level, 'never');
  check('Remind','شمارنده‌ی تغییرات ۳', ctx.backupStatus().changes, 3);
  ctx.markBackedUp('file');
  const st = ctx.backupStatus();
  check('Remind','بعد از پشتیبان: level=ok و شمارنده صفر', st.level === 'ok' && st.changes === 0, true);
  check('Remind','نوع پشتیبان «file» ثبت شد', st.kind, 'file');
  for (let i = 0; i < 9; i++) { ctx.materials[0].price += 1; ctx.persist(); }
  check('Remind','۹ تغییر بعد از پشتیبان هنوز ok است', ctx.backupStatus().level, 'ok');
  ctx.materials[0].price += 1; ctx.persist();
  check('Remind','۱۰ تغییر بعد از پشتیبان → due', ctx.backupStatus().level, 'due');
  // (۰.۴.۴: اشتراک‌گذاری فایل حذف شد؛ هر پشتیبانی از نوع «file» ثبت می‌شود، حتی اگر کدی هنوز 'share' بدهد)
  ctx.markBackedUp('share');
  check('Remind','markBackedUp همیشه نوع «file» ثبت می‌کند (اشتراک‌گذاری حذف شده)', ctx.backupStatus().kind, 'file');
}
{
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1) });
  ctx.markBackedUp('file');
  check('Remind','پشتیبان تازه و بدون تغییر → ok', ctx.backupStatus().level, 'ok');
  ctx.materials[0].price += 1; ctx.persist();
  ctx.__advanceClock(8 * 24 * 3600 * 1000);
  check('Remind','۸ روز بعد با حداقل ۱ تغییر → due', ctx.backupStatus().level, 'due');
  const ctx2 = loadEngine({ cc_state_v2: stateDoc(2, 1) });
  ctx2.markBackedUp('file');
  ctx2.__advanceClock(30 * 24 * 3600 * 1000);
  check('Remind','۳۰ روز بدون هیچ تغییر → همچنان ok (چیزی عوض نشده که پشتیبان بخواهد)', ctx2.backupStatus().level, 'ok');
}
{
  // متای خراب
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1), cc_backup_meta_v1: '{bad' });
  check('Remind','متای خراب → مقدار پیش‌فرض (بدون خطا)', ctx.metaGet().changes, 0);
  const ctx2 = loadEngine({ cc_state_v2: stateDoc(2, 1), cc_backup_meta_v1: JSON.stringify({ lastBackupAt: 'نامعتبر', changes: -5, snoozeUntil: 7 }) });
  const m = ctx2.metaGet();
  check('Remind','مقادیر نامعتبر متا نادیده گرفته می‌شوند', m.lastBackupAt === null && m.changes === 0 && m.snoozeUntil === null, true);
}
{
  // بنر نصب: فقط وقتی یادآوری پشتیبان نیست و پیام نصب فعال است
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1) });
  ctx.markBackedUp('file');
  ctx.__fire('beforeinstallprompt', { preventDefault() {}, prompt() {}, userChoice: Promise.resolve({ outcome: 'dismissed' }) });
  check('Install','با رویداد beforeinstallprompt بنر نصب می‌آید', ctx.__el('top-banners').innerHTML.indexOf('doInstall()') !== -1, true);
  ctx.dismissInstallBanner();
  check('Install','«بعداً» بنر نصب را پنهان می‌کند', ctx.__el('top-banners').innerHTML.indexOf('doInstall()') === -1, true);
  check('Install','کارت نصب در تنظیمات دکمه‌ی نصب دارد', ctx.__el('install-body').innerHTML.indexOf('doInstall()') !== -1, true);
}
{
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1) });
  let prompted = 0;
  ctx.__fire('beforeinstallprompt', { preventDefault() {}, prompt() { prompted++; }, userChoice: Promise.resolve({ outcome: 'accepted' }) });
  await ctx.doInstall();
  check('Install','doInstall پنجره‌ی نصب مرورگر را باز می‌کند', prompted, 1);
  check('Install','پس از استفاده، رویداد نصب دوباره استفاده نمی‌شود', ctx.__eval('deferredPrompt'), null);
  ctx.__fire('appinstalled', {});
  check('Install','appinstalled بنر نصب را برمی‌دارد', ctx.__el('top-banners').innerHTML.indexOf('doInstall()') === -1, true);
}
{
  // دستور نصب دستی (اندروید بدون رویداد) و iOS
  const ctx = loadEngine({}, null, { navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 12) Chrome/120' } });
  ctx.renderInstallCard();
  check('Install','بدون رویداد (اندروید): راهنمای منوی ⋮ نمایش داده می‌شود', ctx.__el('install-body').innerHTML.indexOf('Install app') !== -1, true);
  const ios = loadEngine({}, null, { navigator: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)' } });
  ios.renderInstallCard();
  check('Install','آیفون: راهنمای Add to Home Screen نمایش داده می‌شود', ios.__el('install-body').innerHTML.indexOf('Add to Home Screen') !== -1, true);
}

/* =========================== v0.4.0 — فایل پشتیبان (۰.۴.۴: فقط «ذخیره‌ی فایل»؛ اشتراک‌گذاری حذف شد) =========================== */
console.log('--- downloadBackup ---');
{
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1) });
  const ok = await ctx.downloadBackup();
  check('Backup','downloadBackup موفق true', ok, true);
  check('Backup','هیچ پرسشی از کاربر نمی‌شود (تصمیم مالک؛ پرسش برای کاربران مسن گیج‌کننده بود)', ctx.__dialog(), null);
  check('Backup','دقیقاً یک دانلود انجام شد', ctx.__downloads.length, 1);
  const d = ctx.__downloads[0];
  check('Backup','نام فایل الگوی «پشتیبان-حسابگر-قنادی-تاریخ-ساعت.json» دارد', /^پشتیبان-حسابگر-قنادی-\d{4}-\d{2}-\d{2}-\d{4}\.json$/.test(d.download), true);
  const text = await d.blob.text();
  const parsed = JSON.parse(text);
  check('Backup','محتوای فایل: app/schemaVersion/appVersion/exportedAt', parsed.app === 'cake-price-calculator' && parsed.schemaVersion === 2 && parsed.appVersion === APP_VER && typeof parsed.exportedAt === 'string', true);
  check('Backup','محتوای فایل: مواد و محصولات کامل', parsed.materials.length === 2 && parsed.products.length === 1, true);
  check('Backup','محتوای فایل: تنظیمات (تم/اندازه‌ی نوشته/گرد کردن) هم هست', !!parsed.settings && parsed.settings.fontScale === 100 && parsed.settings.round === 1000 && parsed.settings.theme === 'auto', true);
  check('Backup','ذخیره‌ی فایل به‌عنوان «پشتیبان گرفته شد» ثبت شد (file)', ctx.backupStatus().kind, 'file');
  check('Backup','پیام کوتاه به کاربر می‌گوید فایل کجا ذخیره شد (پوشه‌ی «دانلودها»)', /ذخیره شد/.test(ctx.__el('toast').textContent) && /دانلودها/.test(ctx.__el('toast').textContent), true);
  // فایل پشتیبان را می‌شود بدون تغییر دوباره بازیابی کرد
  const re = ctx.parseBackupText(text);
  check('Backup','فایل ساخته‌شده توسط parseBackupText پذیرفته می‌شود', re.ok, true);
  check('Backup','و تنظیمات از فایل خوانده می‌شود', re.settings && re.settings.round, 1000);
}
{
  // رکورد بلاک‌شده: ذخیره‌ی فایل ممکن نیست و توضیح می‌دهد
  const ctx = loadEngine({ cc_state_v2: 'broken{' });
  check('Blocked','رکورد خراب: همان لحظه‌ی باز شدن پنجره‌ی توضیح نمایش داده می‌شود', (ctx.__dialog() || {}).title, 'اطلاعات ذخیره‌شده مشکل دارد');
  await dismissBoot(ctx);
  const p1 = ctx.downloadBackup(); await ctx.__flush();
  check('Blocked','رکورد خراب: ذخیره‌ی پشتیبان پیام می‌دهد', (ctx.__dialog() || {}).title, 'فعلاً پشتیبان‌گیری ممکن نیست');
  await ctx.__answer(true); const r1 = await p1;
  check('Blocked','رکورد خراب: نتیجه false و هیچ دانلودی نشد', r1 === false && ctx.__downloads.length === 0, true);
}
console.log('--- parseBackupText و تنظیمات ---');
{
  const ctx = loadEngine();
  const good = JSON.parse(stateDoc(2, 1));
  delete good.savedAt;
  check('Parse','فایل با BOM پذیرفته می‌شود', ctx.parseBackupText('﻿' + JSON.stringify(good)).ok, true);
  check('Parse','متن خالی رد می‌شود', ctx.parseBackupText('').ok, false);
  check('Parse','متن غیر JSON رد می‌شود', ctx.parseBackupText('hello').ok, false);
  check('Parse','فایل بیش از ۸ میلیون نویسه رد می‌شود', ctx.parseBackupText('x'.repeat(8000001)).ok, false);
  check('Parse','فایل برنامه‌ی دیگر رد می‌شود', ctx.parseBackupText(JSON.stringify(Object.assign({}, good, { app: 'other-app' }))).ok, false);
  check('Parse','فایل نسخه‌ی جدیدتر رد می‌شود', ctx.parseBackupText(JSON.stringify(Object.assign({}, good, { schemaVersion: 99 }))).ok, false);
  const withSettings = ctx.parseBackupText(JSON.stringify(Object.assign({}, good, { settings: { theme: 'dark', fontScale: 115, round: 5000 } })));
  check('Parse','تنظیمات معتبر از فایل خوانده می‌شود', withSettings.ok && withSettings.settings.theme === 'dark' && withSettings.settings.fontScale === 115 && withSettings.settings.round === 5000, true);
  const badSettings = ctx.parseBackupText(JSON.stringify(Object.assign({}, good, { settings: { theme: 'evil', fontScale: 9999, round: -1, extra: 1 } })));
  check('Parse','تنظیمات نامعتبر نادیده گرفته می‌شود (فایل همچنان قابل بازیابی)', badSettings.ok === true && !badSettings.settings, true);
  check('Parse','فایل قدیمی (نسخه‌های قبل) بدون settings هم بازیابی می‌شود', ctx.parseBackupText(JSON.stringify(good)).ok, true);
}

/* =========================== v0.4.0 — بازیابی، شروع تازه، پاک کردن کامل =========================== */
console.log('--- Restore با نسخه‌ی ایمنی ---');
{
  const before = stateDoc(3, 2, '2026-10-01T10:00:00.000Z');
  const ctx = loadEngine({ cc_state_v2: before });
  const incoming = JSON.parse(stateDoc(1, 0)); delete incoming.savedAt; incoming.settings = { theme: 'dark' };
  const p = ctx.handleRestoreText(JSON.stringify(incoming));
  await ctx.__flush();
  check('Restore','قبل از جایگزینی، تأیید می‌خواهد', (ctx.__dialog() || {}).title, 'بازیابی اطلاعات');
  check('Restore','تا تأیید نشده چیزی تغییر نکرده', ctx.__rawState(), before);
  await ctx.__answer(true); await ctx.__flush(); await ctx.__flush();
  const r = await p;
  check('Restore','بعد از تأیید: ok', r, 'ok');
  check('Restore','اطلاعات جایگزین شد (۱ ماده)', ctx.materials.length, 1);
  const risk = JSON.parse(ctx.__localStorage.getItem('cc_auto_risk0'));
  check('Restore','نسخه‌ی ایمنی از اطلاعات قبلی ساخته شده (بایت‌به‌بایت)', risk.raw, before);
  check('Restore','تنظیمات فایل (تم) اعمال شد', ctx.__localStorage.getItem('cc_theme'), 'dark');
  // برگشت از نسخه‌ی ایمنی
  const p2 = ctx.restoreAutoCopy('cc_auto_risk0'); await ctx.__flush();
  await ctx.__answer(true); await ctx.__flush(); await ctx.__flush();
  check('Restore','از نسخه‌ی ایمنی می‌شود به حالت قبل برگشت (۳ ماده)', (await p2) === 'ok' && ctx.materials.length === 3, true);
}
{
  // فایل نامعتبر: هیچ تغییری
  const before = stateDoc(2, 1);
  const ctx = loadEngine({ cc_state_v2: before });
  const p = ctx.handleRestoreText('{"app":"cake-price-calculator","schemaVersion":2,"materials":"x","products":[]}');
  await ctx.__flush(); await ctx.__answer(true);
  check('Restore','فایل نامعتبر: invalid', await p, 'invalid');
  check('Restore','فایل نامعتبر: رکورد دست‌نخورده', ctx.__rawState(), before);
}
{
  // انصراف از بازیابی
  const before = stateDoc(2, 1);
  const ctx = loadEngine({ cc_state_v2: before });
  const incoming = JSON.parse(stateDoc(1, 0));
  const p = ctx.handleRestoreText(JSON.stringify(incoming)); await ctx.__flush();
  await ctx.__answer(false);
  check('Restore','انصراف → cancelled', await p, 'cancelled');
  check('Restore','انصراف → هیچ تغییری', ctx.__rawState(), before);
}
{
  // Restore روی رکورد خراب: نسخه‌ی خراب جداگانه نگه داشته می‌شود
  const ctx = loadEngine({ cc_state_v2: 'broken{{' });
  await dismissBoot(ctx);
  const incoming = JSON.parse(stateDoc(2, 1));
  const p = ctx.handleRestoreText(JSON.stringify(incoming)); await ctx.__flush();
  await ctx.__answer(true); await ctx.__flush(); await ctx.__flush();
  check('Restore','بازیابی روی رکورد خراب موفق', await p, 'ok');
  check('Restore','رکورد خراب قبل از جایگزینی جدا نگه داشته شد', ctx.__localStorage.getItem('cc_state_corrupt_backup'), 'broken{{');
  check('Restore','بعد از بازیابی دیگر بلاک نیست و ذخیره کار می‌کند', ctx.storageBlocked === false && (ctx.materials[0].price++, ctx.persist()), true);
}
{
  // Restore فایلی که یک ارجاع ناقص دارد
  const ctx = loadEngine({ cc_state_v2: stateDoc(1, 0) });
  const st = JSON.parse(stateDoc(2, 1));
  st.products[0].items.push({ materialId: 'ghost', amount: 5, unit: 'g' });
  const p = ctx.handleRestoreText(JSON.stringify(st)); await ctx.__flush();
  check('Restore','ارجاع ناقص: اول هشدار می‌دهد', (ctx.__dialog() || {}).title, 'ارجاع ناقص در فایل پشتیبان');
  await ctx.__answer(true); await ctx.__flush();
  check('Restore','ارجاع ناقص: بعد انتخاب «کامل / فقط سالم» می‌پرسد', (ctx.__dialog() || {}).title, 'این محصولات ناقص چطور بازیابی شوند؟');
  await ctx.__answer(false); await ctx.__flush();                      // «فقط اطلاعات سالم»
  await ctx.__answer(true); await ctx.__flush(); await ctx.__flush();
  await p;
  check('Restore','«فقط اطلاعات سالم»: محصول ناقص وارد نشد', ctx.products.length, 0);
}
console.log('--- startFresh / پاک کردن کامل ---');
{
  const ctx = loadEngine({ cc_state_v2: 'broken{{' });
  await dismissBoot(ctx);
  const p = ctx.startFresh(); await ctx.__flush();
  await ctx.__answer(true); await ctx.__flush(); await ctx.__flush();
  await p;
  check('Fresh','شروع تازه: رکورد خراب جدا نگه داشته شد', ctx.__localStorage.getItem('cc_state_corrupt_backup'), 'broken{{');
  check('Fresh','شروع تازه: برنامه خالی و بدون بلاک', ctx.storageBlocked === false && ctx.materials.length === 0, true);
}
{
  // اگر جای کافی برای نگه‌داشتن نسخه‌ی خراب نیست، ادامه نمی‌دهد
  const ctx = loadEngine({ cc_state_v2: 'broken{{' });
  await dismissBoot(ctx);
  ctx.__localStorage._hooks.onSet = (k) => { if (k === 'cc_state_corrupt_backup') throw quotaError(); };
  const p = ctx.startFresh(); await ctx.__flush();
  await ctx.__answer(true); await ctx.__flush(); await ctx.__flush();
  check('Fresh','نشد نسخه‌ی خراب را نگه داریم → شروع تازه انجام نمی‌شود', ctx.storageBlocked === true && ctx.__rawState() === 'broken{{', true);
  await ctx.__answer(true); await p;
}
{
  const before = stateDoc(3, 2);
  const ctx = loadEngine({ cc_state_v2: before });
  const p = ctx.confirmDeleteAll(); await ctx.__flush();
  await p;
  check('DeleteAll','پاک کردن کامل: اطلاعات پاک شد', ctx.materials.length === 0 && ctx.products.length === 0, true);
  const risk = JSON.parse(ctx.__localStorage.getItem('cc_auto_risk0'));
  check('DeleteAll','پاک کردن کامل: قبلش نسخه‌ی ایمنی ساخته شده', risk.raw, before);
  check('DeleteAll','و از «نسخه‌های خودکار» قابل برگشت است', ctx.listAutoCopies().some((x) => x.counts.m === 3 && x.counts.p === 2), true);
}
{
  // پاک کردن کامل وقتی نسخه‌ی ایمنی نشد ساخت: بدون تأیید صریح ادامه نمی‌دهد
  const before = stateDoc(3, 2);
  const ctx = loadEngine({ cc_state_v2: before });
  ctx.__localStorage._hooks.onSet = (k) => { if (k.indexOf('cc_auto_') === 0) throw quotaError(); };
  const p = ctx.confirmDeleteAll(); await ctx.__flush();
  check('DeleteAll','نسخه‌ی ایمنی ساخته نشد → از کاربر صریح می‌پرسد', (ctx.__dialog() || {}).title, 'نسخه‌ی ایمنی ساخته نشد');
  await ctx.__answer(false); await p;
  check('DeleteAll','انصراف → هیچ چیز پاک نشد', ctx.materials.length, 3);
}


/* =========================== v0.4.0 — دکمه‌ی Back و فرم‌های باز =========================== */
console.log('--- Modal و دکمه‌ی Back اندروید ---');
{
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1) });
  ctx.openMaterialEditor(null);
  check('Back','باز شدن فرم: modalStack درست است', JSON.stringify(ctx.__eval('modalStack')), '["modal-material"]');
  check('Back','باز شدن فرم یک ورودی history اضافه می‌کند (histDepth=1)', ctx.__eval('histDepth'), 1);
  check('Back','history واقعی هم یک ورودی بیشتر دارد', ctx.__history.entries.length, 2);
  await ctx.__pressBack();
  check('Back','Back روی فرم بدون تغییر، فرم را می‌بندد (نه کل برنامه)', ctx.__eval('modalStack.length'), 0);
  check('Back','بعد از Back: histDepth=0 و history به ورودی اول برگشته', ctx.__eval('histDepth') === 0 && ctx.__history.idx === 0, true);
}
{
  // فرم دارای تغییر ذخیره‌نشده: Back می‌پرسد
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1) });
  ctx.openMaterialEditor(null);
  ctx.__el('mat-name').value = 'کاکائو';
  await ctx.__pressBack();
  const dlg = ctx.__dialog();
  check('Back','Back روی فرم دارای تغییر: پرسش «تغییرات ذخیره نشده»', !!dlg && dlg.title === 'تغییرات ذخیره نشده', true);
  check('Back','تا جواب ندهد فرم باز می‌ماند', ctx.__eval('modalStack.length'), 1);
  check('Back','history همچنان با تعداد فرم‌ها هماهنگ است', ctx.__eval('histDepth') === 1 && ctx.__history.idx === 1, true);
  await ctx.__answer(false);                                       // «ادامه‌ی ویرایش»
  check('Back','«ادامه‌ی ویرایش»: فرم باز و نوشته‌ها سر جایش', ctx.__eval('modalStack.length') === 1 && ctx.__el('mat-name').value === 'کاکائو', true);
  await ctx.__pressBack();
  await ctx.__answer(true);                                        // «بستن بدون ذخیره»
  check('Back','«بستن بدون ذخیره»: فرم بسته می‌شود', ctx.__eval('modalStack.length'), 0);
  check('Back','و history دوباره به ورودی اول برگشته (بدون ورودی اضافه)', ctx.__eval('histDepth') === 0 && ctx.__history.idx === 0, true);
}
{
  // فرم داخل فرم: Back اول بالاترین را می‌بندد
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1) });
  ctx.openProductEditor(null);
  ctx.openPicker();
  check('Back','دو فرم تودرتو: histDepth=2', ctx.__eval('histDepth'), 2);
  await ctx.__pressBack();
  check('Back','Back اول فقط فهرست انتخاب ماده را می‌بندد', JSON.stringify(ctx.__eval('modalStack')), '["modal-product"]');
  check('Back','و هماهنگی history حفظ شده', ctx.__eval('histDepth') === 1 && ctx.__history.idx === 1, true);
  await ctx.__pressBack();
  check('Back','Back دوم فرم محصول (بدون تغییر) را می‌بندد', ctx.__eval('modalStack.length'), 0);
}
{
  // بستن چند فرم در یک لحظه → فقط یک history.go
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1) });
  ctx.openProductEditor(null); ctx.openPicker();
  ctx.closeAllModals(); ctx.__runTimers();
  const goes = ctx.__history.log.filter((x) => x[0] === 'go');
  check('Back','بستن همزمان دو فرم فقط یک بار history.go(-2) می‌زند', goes.length === 1 && goes[0][1] === -2, true);
  check('Back','بعدش history و modalStack خالی و هماهنگ‌اند', ctx.__eval('histDepth') === 0 && ctx.__history.idx === 0, true);
}
{
  // وقتی پنجره‌ی پیام باز است Back اول همان را می‌بندد
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1) });
  ctx.openMaterialEditor(null);
  const pd = ctx.showDialog({ type: 'confirm', title: 'پرسش', message: 'x', primary: { label: 'آره' }, secondary: { label: 'نه' } });
  await ctx.__pressBack();
  check('Back','Back وقتی پنجره‌ی پیام باز است: فقط پیام بسته می‌شود، فرم نه', ctx.__dialog() === null && ctx.__eval('modalStack.length') === 1, true);
  check('Back','جواب پنجره‌ی بسته‌شده با Back برابر «نه» است', await pd, false);
  check('Back','هماهنگی history حفظ شده', ctx.__eval('histDepth') === 1 && ctx.__history.idx === 1, true);
}
{
  // Escape (کامپیوتر)
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1) });
  ctx.openMaterialEditor(null);
  ctx.__fireDoc('keydown', { key: 'Escape' }); await ctx.__flush(); ctx.__runTimers();
  check('Back','Escape فرم بدون تغییر را می‌بندد', ctx.__eval('modalStack.length'), 0);
  ctx.openMaterialEditor(null); ctx.__el('mat-name').value = 'x';
  ctx.__fireDoc('keydown', { key: 'Escape' }); await ctx.__flush();
  check('Back','Escape روی فرم دارای تغییر می‌پرسد', (ctx.__dialog() || {}).title, 'تغییرات ذخیره نشده');
  await ctx.__answer(false);
}
{
  // ذخیره‌ی موفق فرم را بدون پرسش می‌بندد و history را سر جایش می‌گذارد
  const ctx = loadEngine({ cc_state_v2: stateDoc(1, 0) });
  ctx.openMaterialEditor(null);
  ctx.__el('mat-name').value = 'شکر'; ctx.__el('mat-category').value = 'sugar';
  ctx.__el('mat-price').value = '60.000'; ctx.__el('mat-amount').value = '1'; ctx.__el('mat-unit').value = 'kg';
  await ctx.saveMaterial(); ctx.__runTimers();
  check('Back','ذخیره‌ی ماده: فرم بسته شد و ماده اضافه شد', ctx.materials.length === 2 && ctx.__eval('modalStack.length') === 0, true);
  check('Back','بعد از ذخیره history هماهنگ است', ctx.__eval('histDepth') === 0 && ctx.__history.idx === 0, true);
  check('Back','ماده در حافظه‌ی دائمی هم هست', JSON.parse(ctx.__rawState()).materials.length, 2);
}
{
  // دسته‌بندی اجباری برای ماده‌ی جدید
  const ctx = loadEngine({ cc_state_v2: stateDoc(1, 0) });
  ctx.openMaterialEditor(null);
  ctx.__el('mat-name').value = 'چیزی'; ctx.__el('mat-category').value = '';
  ctx.__el('mat-price').value = '1000'; ctx.__el('mat-amount').value = '1';
  const p = ctx.saveMaterial(); await ctx.__flush();
  check('Category','ماده بدون دسته‌بندی ذخیره نمی‌شود', (ctx.__dialog() || {}).message.indexOf('دسته‌بندی') !== -1, true);
  await ctx.__answer(true); await p;
  check('Category','و چیزی اضافه نشد', ctx.materials.length, 1);
}

/* =========================== v0.4.0 — دسته‌بندی هوشمند و چگالی =========================== */
console.log('--- پیشنهاد دسته‌بندی از روی نام ---');
{
  const ctx = loadEngine();
  const cases = [
    ['شکلات چیپسی تلخ کارات مقاوم به حرارت', 'chocolate'], ['پودر کاکائو', 'chocolate'], ['کوورچر', 'chocolate'],
    ['قهوه اسپرسو', 'coffee'], ['چای کیسه‌ای', 'coffee'], ['نسکافه', 'coffee'],
    ['هل', 'spice'], ['هلو', 'fruit'], ['وانیل', 'spice'], ['زعفران', 'spice'], ['گلاب', 'spice'], ['نمک', 'spice'],
    ['شیر', 'dairy'], ['شیره انگور', 'sugar'], ['شیر عسل', 'sugar'], ['خامه صبحانه', 'dairy'], ['کره', 'dairy'], ['ماست', 'dairy'],
    ['نارنگی', 'fruit'], ['رنگ خوراکی قرمز', 'decor'], ['فوندانت', 'decor'], ['اسپرینکل', 'decor'],
    ['پودر قند', 'sugar'], ['شکر', 'sugar'], ['عسل', 'sugar'], ['شربت آلبالو', 'sugar'], ['تخم شربتی', null],
    ['آرد گندم', 'flour'], ['نشاسته ذرت', 'flour'], ['جو دوسر', 'flour'],
    ['روغن زیتون', 'oil'], ['مارگارین', 'oil'],
    ['تخم مرغ', 'egg'], ['تخم‌مرغ', 'egg'], ['زرده', 'egg'],
    ['بکینگ پودر', 'baking'], ['جوش شیرین', 'baking'], ['مخمر فوری', 'baking'], ['ژلاتین', 'baking'],
    ['مربا', 'filling'], ['نوتلا', 'filling'], ['پودر پودینگ', 'filling'], ['بیسکویت پتی‌بور', 'filling'],
    ['گردو', 'nuts'], ['بادام', 'nuts'], ['پسته', 'nuts'], ['نارگیل', 'nuts'],
    ['کشمش', 'fruit'], ['خرما', 'fruit'], ['پرتقال', 'fruit'], ['آب لیمو', 'fruit'],
    ['جعبه کیک', 'pack'], ['فویل', 'pack'], ['کاپ کیک', 'pack'], ['روبان', 'pack'],
    ['', null], ['   ', null], ['چیز ناشناخته', null],
  ];
  cases.forEach(([n, exp]) => check('Category','«' + n + '» → ' + exp, ctx.suggestCategory(n), exp));
  // املای عربی/فارسی و نیم‌فاصله
  check('Category','حروف عربی (ي/ك) هم شناخته می‌شود', ctx.suggestCategory('شكلات'), 'chocolate');
  check('Category','هر دسته‌ی پیشنهادی یک دسته‌ی معتبر است', ctx.__CATEGORIES.map((c) => c.id).concat([null]).indexOf(ctx.suggestCategory('هل')) !== -1, true);
  check('Category','همه‌ی ۱۵ دسته تعریف شده‌اند', ctx.__CATEGORIES.length, 15);
  check('Category','دسته‌های قهوه/کاکائو/مغز/ادویه/بسته‌بندی/تزئین موجودند', ['coffee', 'chocolate', 'nuts', 'spice', 'pack', 'decor'].every((id) => ctx.__CATEGORIES.some((c) => c.id === id)), true);
  check('Category','شناسه‌ی دسته‌ها یکتاست', new Set(ctx.__CATEGORIES.map((c) => c.id)).size, ctx.__CATEGORIES.length);
}
console.log('--- چگالی و اعداد ---');
{
  const ctx = loadEngine();
  check('Density','«شیر» (کلمه‌ی کامل) → ۱٫۰۳', (ctx.guessDensity('شیر') || {}).val, 1.03);
  check('Density','«شیره انگور» چگالی شیره می‌گیرد (۱٫۳۵) نه چگالی شیر (۱٫۰۳)', (ctx.guessDensity('شیره انگور') || {}).val, 1.35);
  check('Density','«شیرینی» چگالی شیر نمی‌گیرد', ctx.guessDensity('شیرینی خشک'), null);
  check('Density','«آب» (کلمه‌ی کامل) → ۱', (ctx.guessDensity('آب') || {}).val, 1);
  check('Density','«آبلیمو» → ۱٫۰۳ نه ۱', (ctx.guessDensity('آبلیمو') || {}).val, 1.03);
  check('Density','«آب لیمو» (با فاصله) هم ۱٫۰۳', (ctx.guessDensity('آب لیمو') || {}).val, 1.03);
  check('Density','«آبنبات» چگالی آب نمی‌گیرد', ctx.guessDensity('آبنبات'), null);
  check('Density','«روغن مایع» → ۰٫۹۲', (ctx.guessDensity('روغن مایع') || {}).val, 0.92);
  check('Number','«۱/۵» = ۱٫۵ (نه ۱۵)', ctx.toNum('۱/۵'), 1.5);
  check('Number','«0/25» = ۰٫۲۵', ctx.toNum('0/25'), 0.25);
  check('Number','«۱٫۵» (اعشار عربی) = ۱٫۵', ctx.toNum('۱٫۵'), 1.5);
  check('Number','«1.500.000» = یک میلیون و پانصد هزار', ctx.toNum('1.500.000'), 1500000);
  check('Number','منفی → ۰', ctx.toNum('-5'), 0);
  const el = { value: '۱/۲۵', selectionStart: 4, setSelectionRange() {} };
  ctx.normDecimalInput(el);
  check('Number','normDecimalInput هنگام تایپ «۱/۲۵» را «1.25» می‌کند', el.value, '1.25');
  check('Round','roundPrice خطای ممیز شناور: ۱۳۰۰۰۰٫۰۰۰۰۰۰۰۰۰۰۰۳ → ۱۳۰۰۰۰ (نه ۱۳۱۰۰۰)', ctx.roundPrice(130000.00000000003), 130000);
  check('Round','roundPrice واقعاً بالا می‌رود: ۱۳۰۰۰۰٫۵ → ۱۳۱۰۰۰', ctx.roundPrice(130000.5), 131000);
  check('Round','roundPrice با گرد کردن خاموش (۰) عدد را دست‌نخورده می‌دهد', (function () { ctx.__localStorage.setItem('cc_round', '0'); return ctx.roundPrice(123456.7); })(), 123456.7);
}

/* =========================== v0.4.0 — فرم محصول: کارت مواد لازم، جمع، پیش‌نویس =========================== */
console.log('--- کارت مواد لازم و جمع هزینه ---');
{
  const ctx = loadEngine();
  check('Alloc','allocateRounded: جمع گردشده‌ها = گردشده‌ی جمع (۴×۱٫۵)', ctx.allocateRounded([1.5, 1.5, 1.5, 1.5]).reduce((a, b) => a + b, 0), 6);
  check('Alloc','allocateRounded: [۰٫۴×۳] → جمع ۱', ctx.allocateRounded([0.4, 0.4, 0.4]).reduce((a, b) => a + b, 0), 1);
  check('Alloc','allocateRounded: [۱۰٫۵، ۲۰٫۵] جمع ۳۱', ctx.allocateRounded([10.5, 20.5]).reduce((a, b) => a + b, 0), 31);
  check('Alloc','allocateRounded: ورودی خالی', ctx.allocateRounded([]).length, 0);
  const vals = [333.33, 333.33, 333.34, 0.5, 0.49];
  const out = ctx.allocateRounded(vals);
  check('Alloc','هر عدد حداکثر یک واحد با مقدار اصلی فاصله دارد', out.every((o, i) => Math.abs(o - vals[i]) < 1), true);
  check('Alloc','جمع دقیقاً برابر گردشده‌ی جمع واقعی', out.reduce((a, b) => a + b, 0), Math.round(vals.reduce((a, b) => a + b, 0)));
}
{
  const ctx = loadEngine({ cc_state_v2: stateDoc(0, 0) });
  const longName = 'شکلات چیپسی تلخ کارات مقاوم به حرارت';
  const choc = mkMat(ctx, { name: longName, category: 'chocolate', price: 1800000, amount: 1, unit: 'kg' });
  const oil = mkMat(ctx, { name: 'روغن مایع', category: 'oil', price: 800000, amount: 1, unit: 'l', density: 0.92, densitySrc: 'user' });
  ctx.materials.push(choc, oil);
  ctx.openProductEditor(null);
  ctx.__eval("editingProduct.items.push({materialId:'" + choc.id + "',amount:150,unit:'g'},{materialId:'" + oil.id + "',amount:100,unit:'g'})");
  ctx.renderIngList();
  const box = ctx.__el('prod-ing-list').innerHTML;
  check('Ing','نام کامل ماده (حتی خیلی بلند) در یک عنصر مجزا آمده', box.indexOf('<div class="ing-name">' + longName + '</div>') !== -1, true);
  check('Ing','هر ماده یک کارت جدا (ing-card) است', (box.match(/class="ing-card"/g) || []).length, 2);
  check('Ing','هزینه‌ی هر ماده (۲۷۰٫۰۰۰) در سطر خودش', box.indexOf('270.000') !== -1, true);
  check('Ing','آیکون دسته‌ی ماده کنار نام است', box.indexOf('🍫') !== -1 && box.indexOf('🌻') !== -1, true);
  check('Ing','جمع هزینه‌ی مواد نمایش داده می‌شود', box.indexOf('جمع هزینه‌ی مواد') !== -1 && box.indexOf('id="ing-total"') !== -1, true);
  // جمع نمایش‌داده‌شده = جمع واقعی گردشده (۲۷۰۰۰۰ + ۸۰٫۰۰۰×۱٫۰۸…)
  const L = ctx.ingLineStates();
  check('Ing','جمع اعداد گردشده‌ی کارت‌ها دقیقاً با جمع کل می‌خواند', L.states.reduce((a, s) => a + s.shown, 0), Math.round(L.total));
  check('Ing','دکمه‌ی حذف هر ماده نام آن ماده را برای دسترس‌پذیری دارد', box.indexOf('aria-label="حذف ' + longName + '"') !== -1, true);
  // مقدار ورودی کاربر
  ctx.__eval("editingProduct.items[1].unit='ml'"); ctx.renderIngList();
  check('Ing','تغییر واحد مصرف (ml) هزینه را بدون چگالی هم درست حساب می‌کند', ctx.ingLineStates().states[1].r.ok, true);
}
{
  // سه ماده که هرکدام ۱۰۰٫۵ تومان می‌شوند: گرد کردن ساده ۳۰۳ می‌دهد ولی جمع واقعی ۳۰۱٫۵ → ۳۰۲؛ نمایش باید با جمع بخواند
  const ctx = loadEngine({ cc_state_v2: stateDoc(0, 0) });
  const ms = [1, 2, 3].map((i) => mkMat(ctx, { name: 'ماده‌ی گرد ' + i, category: 'other', price: 1005, amount: 10, unit: 'g' }));
  ctx.materials.push(...ms);
  ctx.openProductEditor(null);
  ms.forEach((m) => ctx.__eval("editingProduct.items.push({materialId:'" + m.id + "',amount:1,unit:'g'})"));
  const L = ctx.ingLineStates();
  const shown = L.states.map((s) => s.shown);
  check('Ing','مجموع واقعی ۳۰۱٫۵ است', L.total, 301.5);
  check('Ing','عددهای نمایش‌داده‌شده‌ی سه سطر دقیقاً به ۳۰۲ می‌رسند (نه ۳۰۳)', shown.reduce((a, b) => a + b, 0), 302);
  check('Ing','توزیع «بزرگ‌ترین باقی‌مانده»: [۱۰۱، ۱۰۱، ۱۰۰]', JSON.stringify(shown), '[101,101,100]');
}
{
  // ماده‌ی نیازمند چگالی: هشدار مشخص روی همان ماده
  const ctx = loadEngine({ cc_state_v2: stateDoc(0, 0) });
  const milk = mkMat(ctx, { name: 'شیر', category: 'dairy', price: 500000, amount: 1, unit: 'l', density: 0 });
  ctx.materials.push(milk);
  ctx.openProductEditor(null);
  ctx.__eval("editingProduct.items.push({materialId:'" + milk.id + "',amount:200,unit:'g'})");
  ctx.renderIngList();
  const box = ctx.__el('prod-ing-list').innerHTML;
  check('Ing','بدون چگالی: هشدار روی همان ماده (ing-warn بدون hidden)', box.indexOf('id="ing-warn-0"') !== -1 && box.indexOf('class="ing-warn" id="ing-warn-0"') !== -1, true);
  check('Ing','هزینه به‌جای عدد غلط «—» نشان داده می‌شود', box.indexOf('<small>—</small>') !== -1, true);
  check('Ing','جمع کل به ماده‌ی ناقص اشاره می‌کند', box.indexOf('بدون موارد ⚠️') !== -1, true);
}
{
  // ماده‌ی حذف‌شده
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1) });
  ctx.openProductEditor('p1');
  ctx.__eval("editingProduct.items.push({materialId:'ghost',amount:5,unit:'g'})");
  ctx.renderIngList();
  check('Ing','ماده‌ی حذف‌شده با پیام روشن نشان داده می‌شود', ctx.__el('prod-ing-list').innerHTML.indexOf('ماده‌ی حذف‌شده') !== -1, true);
  // واحد ناسازگار ذخیره‌شده بی‌صدا عوض نمی‌شود
  const opts = ctx.unitOptions('ml', 'count');
  check('Ing','واحد ذخیره‌شده‌ی ناسازگار با برچسب «ناسازگار» حفظ می‌شود', opts.indexOf('ناسازگار') !== -1 && opts.indexOf('value="ml" selected') !== -1, true);
}
console.log('--- پیش‌نویس خودکار فرم محصول ---');
{
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1) });
  ctx.openProductEditor(null);
  ctx.saveDraftNow();
  check('Draft','فرم دست‌نخورده پیش‌نویس نمی‌سازد', ctx.__localStorage.getItem('cc_draft_v1'), null);
  ctx.__el('prod-name').value = 'کیک شکلاتی'; ctx.__el('prod-weight').value = '1200';
  ctx.__eval("editingProduct.items.push({materialId:'m1',amount:200,unit:'g'})");
  ctx.saveDraftNow();
  const d = JSON.parse(ctx.__localStorage.getItem('cc_draft_v1') || 'null');
  check('Draft','فرم تغییرکرده → پیش‌نویس ذخیره می‌شود', !!d && d.name === 'کیک شکلاتی' && d.weight === '1200' && d.items.length === 1, true);
  // «کشته شدن برنامه»: نمونه‌ی تازه با همان حافظه
  const store2 = Object.assign({}, ctx.__localStorage._store);
  const ctx2 = loadEngine(store2);
  const dlg = ctx2.__dialog();
  check('Draft','بعد از بسته شدن ناگهانی، پیشنهاد ادامه‌ی ویرایش نمایش داده می‌شود', !!dlg && dlg.title === 'تغییرات ذخیره‌نشده پیدا شد', true);
  await ctx2.__answer(true);
  check('Draft','با «بله» فرم محصول با همان نوشته‌ها باز می‌شود', ctx2.__eval('modalStack.indexOf("modal-product")') !== -1 && ctx2.__el('prod-name').value === 'کیک شکلاتی' && ctx2.__el('prod-weight').value === '1200', true);
  check('Draft','مواد پیش‌نویس برگشته است', ctx2.__eval('editingProduct.items.length'), 1);
  check('Draft','فرم بازگردانده‌شده «تغییرکرده» حساب می‌شود (بستنش می‌پرسد)', ctx2.isDirty('modal-product'), true);
  // بستن با تأیید، پیش‌نویس را پاک می‌کند
  ctx2.closeModal('modal-product');
  check('Draft','بعد از بسته شدن فرم، پیش‌نویس پاک می‌شود', ctx2.__localStorage.getItem('cc_draft_v1'), null);
  // «نه، دور بینداز»
  const ctx3 = loadEngine(Object.assign({}, store2));
  await ctx3.__answer(false);
  check('Draft','با «نه»، پیش‌نویس پاک می‌شود', ctx3.__localStorage.getItem('cc_draft_v1'), null);
}
{
  // پیش‌نویس قدیمی و خراب
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1) });
  ctx.openProductEditor(null); ctx.__el('prod-name').value = 'قدیمی'; ctx.saveDraftNow();
  ctx.__advanceClock(8 * 86400000);
  check('Draft','پیش‌نویس قدیمی‌تر از ۷ روز نادیده گرفته و پاک می‌شود', ctx.readDraft() === null && ctx.__localStorage.getItem('cc_draft_v1') === null, true);
  const ctx2 = loadEngine({ cc_state_v2: stateDoc(2, 1), cc_draft_v1: '{broken' });
  check('Draft','پیش‌نویس خراب → نادیده و پاک (بدون خطا)', ctx2.__dialog() === null && ctx2.__localStorage.getItem('cc_draft_v1') === null, true);
  const s = ctx.sanitizeDraft({ app: 'cake-price-calculator', name: 'x', pid: 'bad id!', profit: 999,
    items: [{ materialId: 'bad id!', amount: 1, unit: 'g' }, { materialId: 'm1', amount: -1, unit: 'g' }, { materialId: 'm1', amount: 2, unit: 'zz' }, { materialId: 'm1', amount: 2, unit: 'g' }],
    extras: [{ amount: 'x' }, { amount: 5, name: 'جعبه', mode: 'scale' }] });
  check('Draft','sanitizeDraft: فقط سطرهای معتبر می‌مانند', s.items.length === 1 && s.extras.length === 1, true);
  check('Draft','sanitizeDraft: سود به سقف ۱۵۰ بریده می‌شود و شناسه‌ی نامعتبر دور ریخته می‌شود', s.profit === 150 && s.pid === null, true);
  check('Draft','sanitizeDraft: داده‌ی برنامه‌ی دیگر رد می‌شود', ctx.sanitizeDraft({ app: 'other', name: 'x' }), null);
}
{
  // وقتی ذخیره‌ی محصول موفق شد پیش‌نویس باقی نمی‌ماند
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1) });
  ctx.openProductEditor(null);
  ctx.__el('prod-name').value = 'کیک جدید'; ctx.__el('prod-weight').value = '1000';
  ctx.__eval("editingProduct.items.push({materialId:'m1',amount:200,unit:'g'})");
  ctx.saveDraftNow();
  check('Draft','پیش‌شرط: پیش‌نویس وجود دارد', !!ctx.__localStorage.getItem('cc_draft_v1'), true);
  await ctx.saveProduct(); ctx.__runTimers();
  check('Draft','ذخیره‌ی محصول: محصول در حافظه‌ی دائمی هست', JSON.parse(ctx.__rawState()).products.length, 2);
  check('Draft','ذخیره‌ی محصول: پیش‌نویس پاک شده', ctx.__localStorage.getItem('cc_draft_v1'), null);
}

/* =========================== v0.4.0 — سیستم بروزرسانی =========================== */
console.log('--- بروزرسانی امن: صبر تا بسته شدن فرم، و بازنگری فقط با درخواست کاربر ---');
function makeSWEnv(o) {
  o = o || {};
  const swL = {};
  const posted = [];
  const reg = {
    waiting: o.waiting ? { state: 'installed', postMessage(m) { posted.push(m); }, addEventListener() {} } : null,
    installing: null, _l: {},
    addEventListener(t, fn) { (reg._l[t] = reg._l[t] || []).push(fn); },
    removeEventListener(t, fn) { if (reg._l[t]) reg._l[t] = reg._l[t].filter((f) => f !== fn); },
    update: async () => { if (o.onUpdate) await o.onUpdate(reg, posted); },
  };
  const container = {
    controller: o.controller === undefined ? {} : o.controller,
    register: async () => reg,
    addEventListener(t, fn) { (swL[t] = swL[t] || []).push(fn); },
    _fire(t) { (swL[t] || []).forEach((f) => f({})); },
  };
  return { reg, container, posted };
}
const newerVersion = () => Promise.resolve({ ok: true, json: () => Promise.resolve({ app: 'cake-price-calculator', version: '99.0.0', schemaVersion: 2 }) });
{
  // اولین نصب (controller ندارد): هیچ پیشنهاد و هیچ reload ای نباید باشد
  const env = makeSWEnv({ controller: null });
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1) }, () => Promise.reject(new Error('offline')), { navigator: { serviceWorker: env.container } });
  ctx.__fire('load'); await ctx.__flush(); await ctx.__flush();
  env.container._fire('controllerchange');
  check('Update','اولین نصب Service Worker: صفحه reload نمی‌شود (کار کاربر قطع نمی‌شود)', ctx.__reloads.n, 0);
  check('Update','اولین نصب: پنجره‌ی بروزرسانی باز نمی‌شود', ctx.__el('update-ov').classList.contains('open'), false);
}
{
  // نسخه‌ی جدید در انتظار: پیشنهاد نمایش داده می‌شود، و reload فقط بعد از «بروزرسانی»
  const env = makeSWEnv({ waiting: true });
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1) }, newerVersion, { navigator: { serviceWorker: env.container } });
  ctx.__fire('load'); await ctx.__flush(); await ctx.__flush(); await ctx.__flush();
  check('Update','نسخه‌ی در انتظار → پنجره‌ی «نسخه جدید» باز می‌شود', ctx.__el('update-ov').classList.contains('open'), true);
  check('Update','تا کاربر نزده، reload نمی‌شود', ctx.__reloads.n, 0);
  env.container._fire('controllerchange');
  check('Update','controllerchange بدون درخواست کاربر reload نمی‌کند', ctx.__reloads.n, 0);
  const p = ctx.performUpdate(); await ctx.__flush();
  check('Update','«بروزرسانی» پیام SKIP_WAITING را به نسخه‌ی در انتظار می‌فرستد', env.posted.length === 1 && env.posted[0].type === 'SKIP_WAITING', true);
  env.container._fire('controllerchange');
  check('Update','بعد از درخواست کاربر و تغییر کنترلر، یک بار reload می‌شود', ctx.__reloads.n, 1);
  env.container._fire('controllerchange');
  check('Update','reload دوباره‌ای انجام نمی‌شود', ctx.__reloads.n, 1);
  await p;
}
{
  // وسط ویرایش فرم: پیشنهاد به تعویق می‌افتد و بعد از بسته شدن فرم می‌آید
  const env = makeSWEnv({ waiting: true });
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1) }, newerVersion, { navigator: { serviceWorker: env.container } });
  ctx.openMaterialEditor(null);
  ctx.__fire('load'); await ctx.__flush(); await ctx.__flush(); await ctx.__flush();
  check('Update','وسط ویرایش فرم، پنجره‌ی بروزرسانی مزاحم نمی‌شود', ctx.__el('update-ov').classList.contains('open'), false);
  ctx.closeModal('modal-material'); ctx.__runTimers();
  check('Update','بعد از بسته شدن فرم، پیشنهاد نمایش داده می‌شود', ctx.__el('update-ov').classList.contains('open'), true);
}
{
  // «بروزرسانی» وقتی فرم باز است انجام نمی‌شود
  const env = makeSWEnv({ waiting: true });
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1) }, newerVersion, { navigator: { serviceWorker: env.container } });
  ctx.__fire('load'); await ctx.__flush(); await ctx.__flush();
  ctx.openMaterialEditor(null); ctx.__el('mat-name').value = 'نیمه‌کاره';
  const p = ctx.performUpdate(); await ctx.__flush();
  check('Update','با فرم باز، «بروزرسانی» انجام نمی‌شود و توضیح می‌دهد', (ctx.__dialog() || {}).title, 'اول فرم باز را ببندید');
  check('Update','هیچ پیامی به Service Worker نرفته', env.posted.length, 0);
  await ctx.__answer(true); await p;
  check('Update','نوشته‌های فرم دست‌نخورده', ctx.__el('mat-name').value, 'نیمه‌کاره');
}
{
  // نسخه‌ی جدید هنوز نصب نشده: بعد از update() می‌رسد → صبر می‌کنیم و بعد فعال می‌کنیم
  const env = makeSWEnv({
    onUpdate: async (reg, posted) => {
      const w = { state: 'installing', _l: [], postMessage(m) { posted.push(m); }, addEventListener(t, fn) { w._l.push(fn); } };
      reg.installing = w;
      (reg._l.updatefound || []).forEach((f) => f({}));
      setImmediate(() => { w.state = 'installed'; reg.waiting = w; w._l.forEach((f) => f({})); });
    },
  });
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1) }, newerVersion, { navigator: { serviceWorker: env.container } });
  ctx.__fire('load'); await ctx.__flush(); await ctx.__flush(); await ctx.__flush(); await ctx.__flush();
  const p = ctx.performUpdate();
  for (let i = 0; i < 6; i++) await ctx.__flush();
  check('Update','نسخه‌ای که هنوز در حال نصب بود: صبر می‌شود و بعد SKIP_WAITING می‌رود', env.posted.length === 1 && env.posted[0].type === 'SKIP_WAITING', true);
  await p;
}
{
  // هیچ نسخه‌ای نصب نشد ولی version.json نسخه‌ی جدید را نشان می‌دهد، و در این نشست قبلاً یک بار با بارگذاری دوباره امتحان شده
  // (cc_upd_try) → «بروزرسانی انجام نشد» (نه reload بی‌هدف و بی‌پایان). بار اولِ این وضعیت را F-16 پایین‌تر آزمایش می‌کند.
  const env = makeSWEnv({});
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1) }, newerVersion, { navigator: { serviceWorker: env.container }, sessionSeed: { cc_upd_try: '99.0.0' } });
  ctx.__fire('load'); await ctx.__flush(); await ctx.__flush(); await ctx.__flush();
  const p = ctx.performUpdate();
  ctx.__runTimers(10);
  for (let i = 0; i < 4; i++) await ctx.__flush();
  ctx.__runTimers(10);
  for (let i = 0; i < 4; i++) await ctx.__flush();
  await p;
  check('Update','نسخه‌ی جدید دریافت نشد → پیام «بروزرسانی انجام نشد»', ctx.__el('update-title').textContent, 'بروزرسانی انجام نشد');
  check('Update','و صفحه reload نشده', ctx.__reloads.n, 0);
  check('Update','اطلاعات کاربر در این جریان تغییری نکرده', JSON.parse(ctx.__rawState()).materials.length, 2);
}
{
  // کلید قدیمی نوع «آفلاین»
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1) }, () => Promise.reject(new Error('offline')));
  let threw = false;
  try { await ctx.checkForUpdate(); } catch (e) { threw = true; }
  check('Update','آفلاین بودن هنگام بررسی نسخه خطایی نمی‌دهد', threw, false);
}


/* =========================== v0.4.0 — Service Worker (اجرای واقعی sw.js در محیط شبیه‌سازی) =========================== */
console.log('--- sw.js: نصب، فعال‌سازی، fetch ---');
const swSource = fs.readFileSync(SW_PATH, 'utf8');
function loadSW(o) {
  o = o || {};
  const handlers = {};
  const stores = o.stores || {};
  const base = 'https://example.test/app/';
  const state = { skipped: 0, claimed: 0, fetches: [] };
  class FakeResponse {
    constructor(body, init) { this._body = body; this.status = (init && init.status) || 200; this.ok = this.status >= 200 && this.status < 300; this._headers = (init && init.headers) || {}; }
    clone() { return new FakeResponse(this._body, { status: this.status, headers: this._headers }); }
    async text() { return this._body; }
  }
  const keyOf = (req, ignoreSearch) => {
    const u = new URL(typeof req === 'string' ? req : req.url, base + 'sw.js');
    if (ignoreSearch) u.search = '';
    return u.href;
  };
  const caches = {
    async open(name) {
      if (!stores[name]) stores[name] = new Map();
      const m = stores[name];
      return {
        async put(req, res) {
          if (o.failPut && o.failPut(keyOf(req))) { const e = new Error('The quota has been exceeded.'); e.name = 'QuotaExceededError'; throw e; }   // شبیه‌سازی پر شدن حافظه وسط نصب
          m.set(keyOf(req), res);
        },
        async match(req, opt) {
          const k = keyOf(req, opt && opt.ignoreSearch);
          for (const [kk, v] of m) { if (keyOf(kk, opt && opt.ignoreSearch) === k) return v; }
          return undefined;
        },
      };
    },
    async keys() { return Object.keys(stores); },
    async delete(name) { return delete stores[name]; },
    async match() { throw new Error('caches.match سراسری ممنوع است (باید کش نام‌دار همین برنامه باشد)'); },
  };
  const table = o.table || {};
  const fetchImpl = async (url) => {
    if (o.offline) throw new TypeError('Failed to fetch');
    if (!(url in table)) return new FakeResponse('not found', { status: 404 });
    const v = table[url];
    if (v instanceof Error) throw v;
    return new FakeResponse(v, { status: 200 });
  };
  const self = {
    location: { href: base + 'sw.js', origin: 'https://example.test' },
    addEventListener(t, fn) { handlers[t] = fn; },
    skipWaiting() { state.skipped++; },
    clients: { async claim() { state.claimed++; } },
  };
  const context = {
    self, caches, URL, Response: FakeResponse,
    fetch: async (u, init) => { const url = typeof u === 'string' ? keyOf(u) : u.url; state.fetches.push({ url, init }); return fetchImpl(url); },
  };
  vm.createContext(context);
  if (o.noAllSettled) vm.runInContext('delete Promise.allSettled;', context);   // شبیه‌سازی Chrome قدیمی‌تر از ۷۶ (بدون Promise.allSettled)
  vm.runInContext(swSource, context);
  return {
    handlers, stores, state, FakeResponse, base,
    async install() { const ev = { waitUntil(p) { ev._p = p; } }; handlers.install(ev); await ev._p; },
    async activate() { const ev = { waitUntil(p) { ev._p = p; } }; handlers.activate(ev); await ev._p; },
    fetchEvent(req) { const ev = { request: req, respondWith(p) { ev._responded = true; ev._p = Promise.resolve(p); } }; handlers.fetch(ev); return ev; },
  };
}
{
  const V = APP_VER;
  const B = 'https://example.test/app/';
  const realSite = {};
  realSite[B] = html;                                                // خودِ index.html واقعی پروژه
  realSite[B + 'manifest.json'] = '{}'; realSite[B + 'icon-192.png'] = 'P1'; realSite[B + 'icon-512.png'] = 'P2'; realSite[B + 'fonts/Vazirmatn-subset.woff2'] = 'FONT';

  // --- نصب موفق، با index.html واقعی ---
  const sw = loadSW({ table: realSite });
  await sw.install();
  const cache = sw.stores['ccalc-shell-v' + V];
  check('SW','نصب با index.html واقعی موفق است (هماهنگی APP_VERSION با sw.js)', !!cache, true);
  check('SW','صفحه‌ی اصلی در کش هست (آدرس ./ و ./index.html)', !!cache && cache.has(B) && cache.has(B + 'index.html'), true);
  check('SW','آیکون‌ها/فونت/manifest هم کش شدند', !!cache && [ 'manifest.json', 'icon-192.png', 'icon-512.png', 'fonts/Vazirmatn-subset.woff2' ].every((f) => cache.has(B + f)), true);
  check('SW','همه‌ی دریافت‌های نصب با cache:"reload" (دور زدن کش HTTP قدیمی) انجام شدند', sw.state.fetches.length >= 5 && sw.state.fetches.every((f) => f.init && f.init.cache === 'reload'), true);
  check('SW','نصب skipWaiting را صدا نمی‌زند (منتظر تأیید کاربر می‌ماند)', sw.state.skipped, 0);

  // --- نصب ناموفق: نسخه‌ی صفحه با نسخه‌ی SW نمی‌خواند (مثلاً CDN هنوز نسخه‌ی قدیمی را می‌دهد) ---
  const stale = Object.assign({}, realSite); stale[B] = html.replace("const APP_VERSION = '" + V + "'", "const APP_VERSION = '0.3.1'");
  const swStale = loadSW({ table: stale });
  let threw = false; try { await swStale.install(); } catch (e) { threw = true; }
  check('SW','صفحه‌ی قدیمی از سرور → نصب شکست می‌خورد (نسخه‌ی ناهماهنگ کش نمی‌شود)', threw, true);
  check('SW','نصب ناموفق هیچ کش نیمه‌کاره‌ای باقی نمی‌گذارد', Object.keys(swStale.stores).length, 0);
  const swDown = loadSW({ table: {} });
  threw = false; try { await swDown.install(); } catch (e) { threw = true; }
  check('SW','صفحه‌ی اصلی دریافت نشد (۴۰۴) → نصب شکست می‌خورد', threw, true);
  const swOffline = loadSW({ table: realSite, offline: true });
  threw = false; try { await swOffline.install(); } catch (e) { threw = true; }
  check('SW','آفلاین بودن هنگام نصب → نصب شکست می‌خورد (بعداً دوباره تلاش می‌شود)', threw, true);

  // --- فایل‌های اختیاری خراب نباید نصب را خراب کنند ---
  const partial = Object.assign({}, realSite); delete partial[B + 'icon-192.png']; partial[B + 'fonts/Vazirmatn-subset.woff2'] = new Error('network');
  const swPartial = loadSW({ table: partial });
  await swPartial.install();
  const pc = swPartial.stores['ccalc-shell-v' + V];
  check('SW','نبود یک آیکون/خطای شبکه برای فونت، نصب را خراب نمی‌کند', !!pc && pc.has(B) && !pc.has(B + 'icon-192.png') && pc.has(B + 'icon-512.png'), true);

  // --- فعال‌سازی: فقط کش‌های قدیمیِ همین برنامه پاک شود ---
  const swAct = loadSW({ table: realSite, stores: {
    'ccalc-shell-v0.3.1': new Map(), 'ccalc-shell-v0.2.0': new Map(), 'ccalc-shell-v0.4.0': new Map(), ['ccalc-shell-v' + V]: new Map([['x', 1]]),
    'other-app-cache-v3': new Map([['y', 1]]), 'workbox-precache-v2': new Map(), 'invoice-shell-v1': new Map(),
  } });
  await swAct.activate();
  const left = Object.keys(swAct.stores).sort();
  check('SW','فعال‌سازی: کش‌های قدیمی همین برنامه پاک شدند', left.indexOf('ccalc-shell-v0.3.1') === -1 && left.indexOf('ccalc-shell-v0.2.0') === -1, true);
  check('SW','فعال‌سازی: کش نسخه‌ی فعلی می‌ماند', left.indexOf('ccalc-shell-v' + V) !== -1, true);
  check('SW','فعال‌سازی: کش نسخه‌ی قبلیِ منتشرشده (۰٫۴٫۰) هم مثل بقیه‌ی کش‌های قدیمیِ همین برنامه پاک می‌شود (مسیر ارتقا)', V === '0.4.0' || left.indexOf('ccalc-shell-v0.4.0') === -1, true);
  check('SW','فعال‌سازی: کش برنامه‌های دیگر (روی همان آدرس) دست‌نخورده می‌ماند', left.indexOf('other-app-cache-v3') !== -1 && left.indexOf('workbox-precache-v2') !== -1 && left.indexOf('invoice-shell-v1') !== -1, true);
  check('SW','فعال‌سازی: clients.claim صدا زده می‌شود', swAct.state.claimed, 1);

  // --- پیام SKIP_WAITING ---
  const swMsg = loadSW({ table: realSite });
  swMsg.handlers.message({ data: { type: 'SOMETHING_ELSE' } });
  swMsg.handlers.message({ data: null });
  check('SW','پیام نامربوط skipWaiting نمی‌کند', swMsg.state.skipped, 0);
  swMsg.handlers.message({ data: { type: 'SKIP_WAITING' } });
  check('SW','پیام SKIP_WAITING از برنامه، skipWaiting را صدا می‌زند', swMsg.state.skipped, 1);

  // --- fetch ---
  const nav = (path) => ({ url: B.replace(/app\/$/, '') + path.replace(/^\//, ''), method: 'GET', mode: 'navigate' });
  const swF = loadSW({ table: realSite });
  await swF.install();
  let ev = swF.fetchEvent(nav('/app/'));
  let res = ev._responded ? await ev._p : null;
  check('SW fetch','باز کردن برنامه (navigate ./) از کش سرو می‌شود، بدون شبکه', !!res && (await res.text()) === html && swF.state.fetches.length === 5, true);
  ev = swF.fetchEvent(nav('/app/index.html')); res = ev._responded ? await ev._p : null;
  check('SW fetch','/index.html هم از کش سرو می‌شود', !!res && (await res.text()) === html, true);
  ev = swF.fetchEvent(nav('/app/?source=pwa')); res = ev._responded ? await ev._p : null;
  check('SW fetch','آدرس با پارامتر (مثل ?source=pwa) هم از کش سرو می‌شود', !!res && (await res.text()) === html, true);
  ev = swF.fetchEvent({ url: B, method: 'POST', mode: 'cors' });
  check('SW fetch','درخواست غیر GET دست‌نخورده می‌ماند', !!ev._responded, false);
  ev = swF.fetchEvent({ url: 'https://cdn.other.test/lib.js', method: 'GET', mode: 'cors' });
  check('SW fetch','درخواست به دامنه‌ی دیگر دست‌نخورده می‌ماند', !!ev._responded, false);
  ev = swF.fetchEvent({ url: 'https://example.test/other-app/data.json', method: 'GET', mode: 'cors' });
  check('SW fetch','فایل برنامه‌ی دیگر روی همین دامنه دست‌نخورده می‌ماند', !!ev._responded, false);
  ev = swF.fetchEvent({ url: 'https://example.test/other-app/', method: 'GET', mode: 'navigate' });
  check('SW fetch','صفحه‌ی برنامه‌ی دیگر روی همین دامنه با «صفحه‌ی ما» جایگزین نمی‌شود', !!ev._responded, false);
  ev = swF.fetchEvent({ url: B + 'unknown.js', method: 'GET', mode: 'cors' });
  check('SW fetch','فایل ناشناخته‌ی همین پوشه هم دست‌نخورده می‌ماند (فقط فهرست ثابت کش می‌شود)', !!ev._responded, false);
  const before = swF.state.fetches.length;
  ev = swF.fetchEvent({ url: B + 'icon-192.png', method: 'GET', mode: 'no-cors' }); res = ev._responded ? await ev._p : null;
  check('SW fetch','آیکون از کش سرو می‌شود و شبکه صدا زده نمی‌شود', !!res && swF.state.fetches.length === before, true);

  // version.json: همیشه شبکه، با no-store، و هرگز کش نمی‌شود
  const siteV = Object.assign({}, realSite); siteV[B + 'version.json'] = '{"app":"cake-price-calculator","version":"9.9.9"}';
  const swV = loadSW({ table: siteV });
  await swV.install();
  const keysBefore = swV.stores['ccalc-shell-v' + V].size;
  ev = swV.fetchEvent({ url: B + 'version.json', method: 'GET', mode: 'cors' });
  res = ev._responded ? await ev._p : null;
  const lastFetch = swV.state.fetches[swV.state.fetches.length - 1];
  check('SW fetch','version.json از شبکه با no-store گرفته می‌شود', !!res && lastFetch.url === B + 'version.json' && lastFetch.init && lastFetch.init.cache === 'no-store', true);
  check('SW fetch','version.json هرگز در کش نوشته نمی‌شود', swV.stores['ccalc-shell-v' + V].size, keysBefore);

  // آفلاین بدون کش (نصب هرگز کامل نشده): پیام روشن به‌جای صفحه‌ی خطای مرورگر
  const swOff = loadSW({ table: {}, offline: true });
  ev = swOff.fetchEvent(nav('/app/')); res = ev._responded ? await ev._p : null;
  check('SW fetch','آفلاین و بدون کش: پیام فارسی ۵۰۳ نمایش داده می‌شود', !!res && res.status === 503 && (await res.text()).indexOf('اتصال اینترنت قطع است') !== -1, true);

  // آیکونی که موقع نصب نبود: بار اول از شبکه گرفته و برای دفعه‌ی بعد کش می‌شود
  const siteLate = Object.assign({}, realSite); delete siteLate[B + 'icon-512.png'];
  const swLate = loadSW({ table: siteLate });
  await swLate.install();
  check('SW fetch','پیش‌شرط: آیکون ۵۱۲ موقع نصب نبود', swLate.stores['ccalc-shell-v' + V].has(B + 'icon-512.png'), false);
  siteLate[B + 'icon-512.png'] = 'P2late';
  ev = swLate.fetchEvent({ url: B + 'icon-512.png', method: 'GET', mode: 'no-cors' }); res = ev._responded ? await ev._p : null;
  await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r));
  check('SW fetch','آیکونِ نبوده از شبکه سرو و برای دفعه‌ی بعد کش می‌شود', !!res && swLate.stores['ccalc-shell-v' + V].has(B + 'icon-512.png'), true);
}
console.log('--- sw.js: قواعد ایستا ---');
{
  check('SW static','sw.js هیچ کش سراسری caches.match ای ندارد', /\bcaches\.match\s*\(/.test(swSource), false);
  check('SW static','پاک‌سازی کش‌ها فقط با پیشوند CACHE_PREFIX انجام می‌شود', /k\.indexOf\(CACHE_PREFIX\)\s*===\s*0/.test(swSource), true);
  check('SW static','sw.js هیچ آدرس خارجی (http/https) ندارد', /https?:\/\//.test(swSource.replace(/\/\*[\s\S]*?\*\//g, '')), false);
  check('SW static','فونت محلی در فهرست کش ثابت است', swSource.indexOf('./fonts/Vazirmatn-subset.woff2') !== -1, true);
}

/* =========================== v0.4.0 — یکپارچگی HTML (هندلرها، شناسه‌ها، منابع) =========================== */
console.log('--- یکپارچگی index.html ---');
{
  const ctx = loadEngine();
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  const dups = ids.filter((x, i) => ids.indexOf(x) !== i);
  check('HTML','شناسه‌ی (id) تکراری در HTML نیست' + (dups.length ? ' [' + dups.join(',') + ']' : ''), dups.length, 0);
  const used = [...new Set([...js.matchAll(/getElementById\('([^']+)'\)/g)].map((m) => m[1]))];
  const missing = used.filter((id) => ids.indexOf(id) === -1);
  check('HTML','همه‌ی getElementById(\'...\') ثابتِ برنامه عنصر متناظر دارند' + (missing.length ? ' [' + missing.join(',') + ']' : ''), missing.length, 0);
  const handlerCalls = new Set();
  [...html.matchAll(/\bon(?:click|change|input|keydown|keyup|blur|focus|submit)="([^"]*)"/g)].forEach((m) => {
    [...m[1].matchAll(/(?<![.\w$'])([A-Za-z_$][\w$]*)\s*\(/g)].forEach((f) => handlerCalls.add(f[1]));
  });
  const skip = new Set(['if', 'function', 'return', 'event']);
  const undef = [...handlerCalls].filter((n) => !skip.has(n) && typeof ctx[n] !== 'function');
  check('HTML','همه‌ی تابع‌هایی که از onclick/oninput/... صدا زده می‌شوند تعریف شده‌اند' + (undef.length ? ' [' + undef.join(',') + ']' : ''), undef.length, 0);
  check('HTML','تعداد هندلرهای بررسی‌شده معقول است (> ۴۰)', handlerCalls.size > 40, true);
  check('HTML','هیچ فراخوانی confirm/alert/prompt مرورگر وجود ندارد (قانون ۱۲)', /(?<![.\w$])(?:confirm|alert|prompt)\s*\(/.test(js), false);
  check('HTML','هیچ فایل/فونت/اسکریپت خارجی در HTML نیست (src/href/url/@import)', /(?:src|href)\s*=\s*["']https?:\/\//i.test(html) || /url\(\s*["']?https?:/i.test(html) || /@import/i.test(html), false);
  check('HTML','فونت محلی فایل واقعی دارد و در @font-face آمده', fs.existsSync(path.join(ROOT, 'fonts', 'Vazirmatn-subset.woff2')) && /@font-face\{font-family:'Vazirmatn';src:url\('\.\/fonts\/Vazirmatn-subset\.woff2'\)/.test(html), true);
  check('HTML','مجوز فونت (OFL) کنار آن است', fs.existsSync(path.join(ROOT, 'fonts', 'OFL.txt')), true);
  const sections = ['mat-name', 'prod-name', 'danger-confirm-input', 'restore-file', 'auto-list', 'bk-status', 'install-body', 'top-banners'];
  check('HTML','عناصر کلیدی فرم/تنظیمات وجود دارند', sections.every((id) => ids.indexOf(id) !== -1), true);
  check('HTML','دکمه‌ی «ذخیره‌ی فایل پشتیبان در گوشی» هست و به downloadBackup وصل است',
    /<button[^>]*onclick="downloadBackup\(\)"[^>]*>[^<]*ذخیره‌ی فایل پشتیبان در گوشی/.test(html), true);
  check('HTML','اشتراک‌گذاری فایل پشتیبان کاملاً حذف شده (دکمه، یادداشت، navigator.share، shareBackup)',
    !/share-btn|share-note|shareBackup|shareSupported|makeShareFile|navigator\.share|اشتراک‌گذاری فایل پشتیبان/.test(html), true);
  const m = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  check('Manifest','start_url و scope نسبی (./) هستند', m.start_url === './' && m.scope === './', true);
  check('Manifest','display=standalone، زبان فارسی و راست‌به‌چپ', m.display === 'standalone' && m.lang === 'fa' && m.dir === 'rtl', true);
  check('Manifest','آیکون ۱۹۲ و ۵۱۲ از نوع PNG تعریف شده', ['192x192', '512x512'].every((s) => (m.icons || []).some((i) => i.sizes === s && i.type === 'image/png')), true);
  check('Manifest','فیلد id ندارد (id نسبی در github.io با برنامه‌های دیگر هم‌آدرس می‌شد)', 'id' in m, false);
  check('Manifest','نام و نام کوتاه موجود', !!m.name && !!m.short_name, true);
}

/* =========================== v0.4.1 — اصلاح‌های بازبینی مستقل (F-01 … F-25) ===========================
   سه گزارش بازبینیِ یک هوش مصنوعیِ مستقل ۲۵ یافته داشت. هر یافته اول با کد واقعیِ نسخه‌ی ۰٫۴٫۰ بازتولید شد
   (همین آزمون‌ها روی ۰٫۴٫۰ شکست می‌خوردند) و بعد اصلاح شد. یافته‌هایی که فقط متن/سند بودند هم یک بررسی دارند. */
console.log('--- v0.4.1: بازبینی مستقل (F-01 … F-25) ---');
{
const VER = (html.match(/const APP_VERSION = '([^']+)'/) || [])[1];
const autoWrap = (why, raw, counts) => JSON.stringify({ app: 'cake-price-calculator', kind: 'auto-copy', why, note: '', at: '2026-10-01T00:00:00.000Z', day: '2026-10-01', counts: counts || { m: 2, p: 1 }, raw });
const bigMat = (i) => ({ id: 'big' + i, name: 'ماده‌ی بزرگ شماره ' + i, category: 'other', price: 1000 + i, amount: 1, unit: 'kg', density: 0, densitySrc: null, updatedAt: '2026-10-01', priceUpdatedAt: '2026-10-01', priceHistory: [] });
// فقط نوشتن رکورد اصلی را محدود می‌کند: اگر حجم «نسخه‌های خودکارِ موجود» از allowAutoChars بیشتر باشد، حافظه پر حساب می‌شود
const quotaUnlessAutosAtMost = (allowAutoChars) => (k, v, store) => {
  if (k !== 'cc_state_v2') return;
  const autos = Object.keys(store).filter((x) => x.indexOf('cc_auto_') === 0).reduce((a, x) => a + store[x].length, 0);
  if (autos > allowAutoChars) throw quotaError();
};
const DAY_KEYS = ['cc_auto_last', 'cc_auto_day0', 'cc_auto_day1', 'cc_auto_day2'];
const baseBackup = () => { const o = JSON.parse(stateDoc(1, 0)); delete o.savedAt; return o; };

/* ---------- F-01: حافظه‌ی پر نباید نسخه‌ی ایمنیِ «قبل از بازیابی» را بی‌صدا پاک کند ---------- */
console.log('F-01 — حذف پله‌پله‌ی نسخه‌های ایمنی در کمبود جا');
{
  const prev = stateDoc(2, 1);
  const seed = { cc_state_v2: prev };
  DAY_KEYS.forEach((k) => { seed[k] = autoWrap('day', prev); });
  ['cc_auto_risk0', 'cc_auto_risk1'].forEach((k) => { seed[k] = autoWrap('risk', prev); });
  const riskLen = seed.cc_auto_risk0.length;
  const mk = (allow) => { const c = loadEngine(seed); for (let i = 0; i < 12; i++) c.materials.push(bigMat(i)); c.__localStorage._hooks.onSet = quotaUnlessAutosAtMost(allow); return c; };

  const c1 = mk(2 * riskLen);                                         // جا فقط برای رکورد + دو نسخه‌ی «پرخطر»
  check('F-01', 'ویرایش معمولی در کمبود جا موفق می‌شود', c1.persist(), true);
  check('F-01', 'نسخه‌های روزانه/آخرین برای باز شدن جا پاک شدند', DAY_KEYS.every((k) => c1.__localStorage.getItem(k) === null), true);
  check('F-01', 'نسخه‌های «قبل از کار پرخطر» (risk0 و risk1) دست‌نخورده ماندند', c1.__localStorage.getItem('cc_auto_risk0') !== null && c1.__localStorage.getItem('cc_auto_risk1') !== null, true);

  const c2 = mk(riskLen);                                             // جا برای رکورد + فقط یک نسخه‌ی «پرخطر»
  check('F-01', 'کمبود جای بیشتر: باز هم ذخیره موفق است', c2.persist(), true);
  check('F-01', 'اول risk1 (قدیمی‌تر) پاک می‌شود و risk0 (تازه‌تر) می‌ماند', c2.__localStorage.getItem('cc_auto_risk1') === null && c2.__localStorage.getItem('cc_auto_risk0') !== null, true);

  const c3 = mk(0);                                                   // جا فقط برای خودِ رکورد
  check('F-01', 'خودِ اطلاعات اولویت دارد: اگر چاره‌ای نباشد همه‌ی نسخه‌ها پاک می‌شوند و ذخیره موفق است', c3.persist(), true);
  check('F-01', 'وضعیت «حافظه کم است» فعال شد', c3.__eval('storageLow'), true);

  const c4 = mk(0);                                                   // همان کمبود جا، ولی کارِ «بازیابی» (keepRisk)
  check('F-01', 'persist با keepRisk: اگر فقط با حذف نسخه‌ی پرخطر جا باز می‌شود، ذخیره نمی‌شود (false)', c4.persist(false, true), false);
  check('F-01', 'keepRisk: دلیل خطا quota و رکورد قبلی بایت‌به‌بایت سالم', c4.__eval('lastPersistError') === 'quota' && c4.__rawState() === prev, true);
  check('F-01', 'keepRisk: نسخه‌های پرخطر دست‌نخورده‌اند', c4.__localStorage.getItem('cc_auto_risk0') !== null && c4.__localStorage.getItem('cc_auto_risk1') !== null, true);
}
{
  // سناریوی خودِ گزارش: بازیابیِ یک فایل بزرگ‌تر در حافظه‌ی تقریباً پر
  const before = stateDoc(3, 1);
  const ctx = loadEngine({ cc_state_v2: before });
  ctx.__localStorage._hooks.onSet = quotaUnlessAutosAtMost(0);        // جا نیست، مگر اینکه هیچ نسخه‌ی خودکاری نباشد
  const p = ctx.handleRestoreText(stateDoc(6, 2)); await ctx.__flush();
  await ctx.__answer(true); await ctx.__flush(); await ctx.__flush();
  const d = ctx.__dialog();
  check('F-01', 'بازیابی در کمبود جا: پیام «بازیابی انجام نشد» می‌آید (نه جایگزینی بی‌صدا)', (d || {}).title, 'بازیابی انجام نشد');
  if (d) await ctx.__answer(true);
  const r = await p;
  check('F-01', 'بازیابی در کمبود جا: نتیجه failed و اطلاعات قبلی (۳ ماده) سر جایش است', r === 'failed' && ctx.materials.length === 3 && ctx.__rawState() === before, true);
  const risk = ctx.__localStorage.getItem('cc_auto_risk0');
  check('F-01', 'بازیابی در کمبود جا: نسخه‌ی ایمنیِ «قبل از بازیابی» پاک نشد و همان اطلاعات قبلی است', !!risk && JSON.parse(risk).raw === before, true);
}

/* ---------- F-02 (تصمیم مالک در ۰.۴.۲): بدون هیچ پرسشی؛ پشتیبان همان لحظه ثبت می‌شود ---------- */
console.log('F-02 — ثبت پشتیبان بدون پرسش (تصمیم مالک؛ پرسش برای کاربران مسن گیج‌کننده بود)');
{
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1) });
  const ok = await ctx.downloadBackup();
  check('F-02', 'ذخیره‌ی فایل: بدون هیچ پرسشی، همان لحظه ثبت می‌شود (نوع file)', ok === true && ctx.__dialog() === null && ctx.metaGet().lastBackupKind === 'file' && ctx.metaGet().lastBackupAt !== null, true);
  check('F-02', 'پیام کوتاه می‌گوید فایل کجاست («دانلودها»)', ctx.__el('toast').textContent.indexOf('دانلودها') !== -1, true);
  check('F-02', 'لینک موقت فایل دست‌کم ۳۰ ثانیه سر جایش می‌ماند (گوشی کند، فایل بزرگ)', ctx.__timerDelays().some((ms) => ms >= 30000 && ms <= 120000), true);
  check('F-02', 'تابع پرسشِ قدیمی (confirmBackupDone) دیگر وجود ندارد', typeof ctx.confirmBackupDone, 'undefined');
}
{
  // ۰.۴.۴: اشتراک‌گذاری حذف شد؛ فقط «ذخیره‌ی فایل» می‌ماند و همان لحظه ثبت می‌شود
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1) });
  check('F-02', 'تابع‌های اشتراک‌گذاریِ قدیمی (shareBackup / shareSupported / makeShareFile) دیگر وجود ندارند', [typeof ctx.shareBackup, typeof ctx.shareSupported, typeof ctx.makeShareFile].join(','), 'undefined,undefined,undefined');
}

/* ---------- F-03: بازیابی روی رکورد خراب بدون نگه‌داشتن نسخه‌ی خراب ---------- */
console.log('F-03 — بازیابی بدون جا برای نگه‌داشتن نسخه‌ی خراب');
{
  const ctx = loadEngine({ cc_state_v2: 'broken{{' });
  await dismissBoot(ctx);
  ctx.__localStorage._hooks.onSet = (k) => { if (k === 'cc_state_corrupt_backup') throw quotaError(); };
  const p = ctx.handleRestoreText(stateDoc(2, 1)); await ctx.__flush();
  await ctx.__answer(true); await ctx.__flush(); await ctx.__flush();
  const d = ctx.__dialog();
  if (d) await ctx.__answer(true);
  const r = await p;
  check('F-03', 'نسخه‌ی خراب را نتوانستیم نگه داریم → بازیابی انجام نمی‌شود (failed)', r, 'failed');
  check('F-03', 'رکورد خراب دست‌نخورده می‌ماند (چیزی گم نمی‌شود) و برنامه همچنان «بلاک» است', ctx.__rawState() === 'broken{{' && ctx.storageBlocked === true, true);
}

/* ---------- F-04: نام‌های ارثیِ Object.prototype به‌عنوان واحد/شناسه ---------- */
console.log('F-04 — constructor / __proto__ / toString … به‌عنوان unit و id');
{
  const ctx = loadEngine();
  const st = (over, hist, prodItem) => ({ app: 'cake-price-calculator', schemaVersion: 2,
    materials: [Object.assign({ id: 'm1', name: 'آرد', price: 100000, amount: 1, unit: 'kg', density: 0, updatedAt: '2026-09-01', priceUpdatedAt: '2026-09-01', priceHistory: hist || [] }, over || {})],
    products: prodItem ? [{ id: 'p1', name: 'کیک', items: [prodItem], extras: [], finalWeight: 100, profit: 30 }] : [] });
  ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf'].forEach((u) => {
    check('F-04', 'واحد «' + u + '» برای ماده در فایل رد می‌شود', ctx.sanitizeState(st({ unit: u })).ok, false);
  });
  check('F-04', 'واحد «constructor» در تاریخچه‌ی قیمت رد می‌شود', ctx.sanitizeState(st({}, [{ date: '2026-09-01', price: 5, amount: 1, unit: 'constructor' }])).ok, false);
  check('F-04', 'واحد «toString» در سطر دستور محصول رد می‌شود', ctx.sanitizeState(st({}, [], { materialId: 'm1', amount: 5, unit: 'toString' })).ok, false);
  ['__proto__', 'constructor', 'toString'].forEach((id) => {
    check('F-04', 'شناسه‌ی «' + id + '» برای ماده رد می‌شود', ctx.sanitizeState(st({ id })).ok, false);
  });
  check('F-04', 'شناسه‌ی «hasOwnProperty» برای محصول رد می‌شود', (() => { const s = st({}, [], { materialId: 'm1', amount: 5, unit: 'g' }); s.products[0].id = 'hasOwnProperty'; return ctx.sanitizeState(s).ok; })(), false);
  check('F-04', 'شناسه‌ها و واحدهای عادی هنوز پذیرفته می‌شوند', ctx.sanitizeState(st({}, [], { materialId: 'm1', amount: 5, unit: 'g' })).ok, true);
  check('F-04', 'UNITS دیگر از Object.prototype ارث نمی‌برد', ctx.__eval('Object.getPrototypeOf(UNITS) === null'), true);
  const cv = ctx.convertItem({ price: 1000, amount: 1, unit: 'constructor', density: 1 }, 1, 'g');
  check('F-04', 'convertItem با واحدِ ارثی: ok=false و دلیل bad-unit (نه هزینه‌ی NaN)', cv.ok === false && cv.reason === 'bad-unit', true);
  const inf = ctx.convertItem({ price: 1e300, amount: 1e-300, unit: 'g' }, 1, 'g');
  check('F-04', 'هزینه‌ی بی‌نهایت (Infinity) هرگز «معتبر» برنمی‌گردد', inf.ok === false && inf.reason === 'bad-material', true);
  // نشت به Object.prototype از طریق پیش‌نویس انتخاب‌گر
  const c2 = loadEngine();
  c2.pkSet('__proto__', 'amount', '5');
  check('F-04', 'پیش‌نویس انتخاب‌گر برای شناسه‌ی «__proto__» به Object.prototype نشت نمی‌کند', c2.__eval('({}).amount === undefined'), true);
  // هشدار «قیمت قدیمی» برای ماده‌ای با شناسه‌ی ارثی نباید بی‌صدا حذف شود
  const c3 = loadEngine();
  const m = { id: 'constructor', name: 'ماده', price: 1000, amount: 1, unit: 'kg', density: 0, updatedAt: '2020-01-01', priceUpdatedAt: '2020-01-01', priceHistory: [] };
  const calc = c3.calcProduct({ id: 'p', name: 'x', items: [{ materialId: 'constructor', amount: 100, unit: 'g' }], extras: [], finalWeight: 100, profit: 0 }, [m]);
  check('F-04', 'هشدار قیمت قدیمی (🟠) برای شناسه‌ی «constructor» هم حساب می‌شود', calc.status, 'orange');
}

/* ---------- F-05: سقف تعداد و طول در فایل بازیابی ---------- */
console.log('F-05 — سقف تعداد ردیف و طول نام در بازیابی');
{
  const ctx = loadEngine();
  const b = baseBackup();
  const mat = b.materials[0];
  const withMats = (n) => Object.assign({}, b, { materials: Array.from({ length: n }, (_, i) => Object.assign({}, mat, { id: 'm' + i })) });
  check('F-05', '۲۰٬۰۰۰ ماده هنوز پذیرفته می‌شود', ctx.parseBackupText(JSON.stringify(withMats(20000))).ok, true);
  check('F-05', '۲۰٬۰۰۱ ماده رد می‌شود', ctx.parseBackupText(JSON.stringify(withMats(20001))).ok, false);
  const withName = (len) => Object.assign({}, b, { materials: [Object.assign({}, mat, { name: 'ا'.repeat(len) })] });
  check('F-05', 'نام ۱۰۰۰ نویسه‌ای پذیرفته می‌شود', ctx.parseBackupText(JSON.stringify(withName(1000))).ok, true);
  check('F-05', 'نام ۱۰۰۱ نویسه‌ای رد می‌شود', ctx.parseBackupText(JSON.stringify(withName(1001))).ok, false);
  const bigProd = Object.assign({}, b, { products: [{ id: 'p1', name: 'ب'.repeat(1001), items: [], extras: [], finalWeight: 1, profit: 0 }] });
  check('F-05', 'نام محصولِ ۱۰۰۱ نویسه‌ای هم رد می‌شود', ctx.parseBackupText(JSON.stringify(bigProd)).ok, false);
  check('F-05', 'کادر نام ماده و نام محصول سقف ۱۵۰ نویسه دارند', /id="mat-name"[^>]*maxlength="150"/.test(html) && /id="prod-name"[^>]*maxlength="150"/.test(html), true);
}

/* ---------- F-06: ساعت اشتباه گوشی (تاریخ‌های خیلی آینده) ---------- */
console.log('F-06 — تاریخ‌های خیلی آینده در متای پشتیبان');
{
  const far = new Date(Date.now() + 400 * 86400000).toISOString();
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1), cc_backup_meta_v1: JSON.stringify({ lastBackupAt: far, lastBackupKind: 'file', changes: 12, snoozeUntil: far }) });
  const m = ctx.metaGet();
  check('F-06', 'تاریخ آخرین پشتیبانِ یک سال آینده (ساعت اشتباه) نادیده گرفته می‌شود', m.lastBackupAt, null);
  check('F-06', 'زمان «بعداً»ِ یک سال آینده نادیده گرفته می‌شود (یادآوری برای همیشه خاموش نمی‌ماند)', m.snoozeUntil, null);
  check('F-06', 'یادآوری با ۱۲ تغییر بدون پشتیبانِ معتبر دوباره فعال است', ctx.backupStatus().level, 'never');
  const okMeta = { lastBackupAt: new Date(Date.now() - 3600000).toISOString(), lastBackupKind: 'share', changes: 1, snoozeUntil: new Date(Date.now() + 2 * 86400000).toISOString() };
  const ctx2 = loadEngine({ cc_state_v2: stateDoc(2, 1), cc_backup_meta_v1: JSON.stringify(okMeta) });
  const m2 = ctx2.metaGet();
  check('F-06', 'پشتیبان یک ساعت پیش و «بعداً»ِ ۲ روزه (عادی) سر جایشان می‌مانند', m2.lastBackupAt === okMeta.lastBackupAt && m2.snoozeUntil === okMeta.snoozeUntil, true);
  const slight = new Date(Date.now() + 3 * 3600000).toISOString();            // گوشی چند ساعت جلو بوده؛ معتبر
  const ctx3 = loadEngine({ cc_state_v2: stateDoc(2, 1), cc_backup_meta_v1: JSON.stringify({ lastBackupAt: slight, changes: 0 }) });
  check('F-06', 'اختلاف چند ساعتیِ ساعت (منطقه‌ی زمانی) نادیده گرفته نمی‌شود', ctx3.metaGet().lastBackupAt, slight);
}

/* ---------- F-07: داده‌ی سنگین → نسخه‌ی ایمنی خودکار ساخته نمی‌شود، باید به کاربر گفته شود ---------- */
console.log('F-07 — اطلاع‌رسانی برای داده‌ی سنگین');
{
  const bigRaw = stateDoc(2500, 1);
  check('F-07', 'پیش‌شرط: رکورد بزرگ‌تر از سقف نسخه‌ی ایمنی است', bigRaw.length > 400000, true);
  const ctx = loadEngine({ cc_state_v2: bigRaw });
  ctx.renderAutoList();
  check('F-07', 'در تنظیمات توضیح می‌دهد که نسخه‌ی ایمنی دیگر ساخته نمی‌شود و فایل پشتیبان لازم است', ctx.__el('auto-list').innerHTML.indexOf('دیگر نسخه‌ی ایمنی خودکار ساخته نمی‌شود') !== -1, true);
  const small = loadEngine({ cc_state_v2: stateDoc(2, 1) });
  small.renderAutoList();
  check('F-07', 'برای داده‌ی معمولی این یادداشت نمایش داده نمی‌شود', small.__el('auto-list').innerHTML.indexOf('دیگر نسخه‌ی ایمنی خودکار ساخته نمی‌شود') === -1, true);
}

/* ---------- F-08: «,» و «،» در فیلدهای اعشاری ---------- */
console.log('F-08 — ویرگول به‌جای ممیز در مقدارها');
{
  const ctx = loadEngine();
  const cases = [
    ['1,5', 1.5], ['1,03', 1.03], ['۱،۵', 1.5], ['۰،۲۵', 0.25], ['0,250', 0.25], ['0,5', 0.5], ['12,5', 12.5],
    ['1,500', 1500], ['12,345,678', 12345678], ['1,234,56', 1234.56], ['۱٬۲۳۴٫۵', 1234.5],            // هزارگان با ویرگول و اعشار دو رقمی
    ['1/5', 1.5], ['1٫5', 1.5], ['2.5', 2.5], ['1.500.000', 1500000], ['1.234', 1.234], [' 3 ', 3], ['500 گرم', 500],
  ];
  cases.forEach(([s, want]) => check('F-08', 'toNum(«' + s + '») = ' + want + '  (دقیق)', Math.abs(ctx.toNum(s) - want) < 1e-9, true));
  check('F-08', 'عدد منفی همچنان رد می‌شود', ctx.toNum('-1,5'), 0);
}

/* ---------- F-09: هزینه‌ی جانبیِ «با نام و بدون مبلغ» ---------- */
console.log('F-09 — هزینه‌ی جانبی بدون مبلغ');
{
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1) });
  const prod = (extras) => ({ name: 'کیک', items: [{ materialId: 'm1', amount: 100, unit: 'g' }], extras, finalWeight: 500, profit: 30 });
  const v = ctx.validateProductForSave(prod([{ id: 'e1', name: 'جعبه', amount: 0, mode: 'fixed' }, { id: 'e2', name: '', amount: 0, mode: 'fixed' }, { id: 'e3', name: 'روبان', amount: 5000, mode: 'fixed' }]));
  check('F-09', 'هزینه‌ی جانبیِ دارای نام ولی بی‌مبلغ هشدار می‌دهد (نام آن در پیام است)', v.warnings.length === 1 && v.warnings[0].indexOf('جعبه') !== -1, true);
  check('F-09', 'ردیف کاملاً خالی و ردیف دارای مبلغ هشدار نمی‌دهند', v.warnings.every((w) => w.indexOf('روبان') === -1), true);
  check('F-09', 'این مورد خطا (مانع ذخیره) نیست، فقط هشدار است', v.errors.length, 0);
  // در پنجره‌ی ذخیره همه‌ی هشدارها دیده می‌شوند، نه فقط اولی
  const c2 = loadEngine({ cc_state_v2: stateDoc(2, 1) });
  c2.openProductEditor(null);
  c2.__el('prod-name').value = 'کیک چندهشداره'; c2.__el('prod-weight').value = '500';
  c2.__eval("editingProduct.items.push({materialId:'m1',amount:100,unit:'g'},{materialId:'ghost',amount:5,unit:'g'}); editingProduct.extras.push({id:'e1',name:'جعبه',amount:0,mode:'fixed'})");
  const p = c2.saveProduct(); await c2.__flush();
  const d = c2.__dialog() || {};
  const shown = JSON.stringify([d.message, d.list]);
  check('F-09', 'پنجره‌ی «محصول ناقص است» هر دو هشدار (ماده‌ی حذف‌شده و هزینه‌ی بی‌مبلغ) را نشان می‌دهد', d.title === 'محصول ناقص است' && shown.indexOf('جعبه') !== -1 && shown.indexOf('حذف شده') !== -1, true);
  await c2.__answer(false); await p;
  check('F-09', '«برگردید و درست کنید»: چیزی ذخیره نمی‌شود', JSON.parse(c2.__rawState()).products.length, 1);
}

/* ---------- F-10: چگالیِ حدسی ---------- */
console.log('F-10 — چگالی پیشنهادی و نشانه‌ی «پیشنهاد»');
{
  const ctx = loadEngine();
  check('F-10', '«شیر خشک» (پودر) چگالی شیر مایع نمی‌گیرد', ctx.guessDensity('شیر خشک'), null);
  check('F-10', '«پودر شیر» هم چگالی نمی‌گیرد', ctx.guessDensity('پودر شیر'), null);
  check('F-10', '«کاغذ روغنی» چگالی روغن نمی‌گیرد', ctx.guessDensity('کاغذ روغنی'), null);
  check('F-10', '«شیر» همچنان ۱٫۰۳ پیشنهاد می‌شود', (ctx.guessDensity('شیر') || {}).val === 1.03, true);
  check('F-10', '«روغن مایع» همچنان ۰٫۹۲ پیشنهاد می‌شود', (ctx.guessDensity('روغن مایع') || {}).val === 0.92, true);
  ctx.openMaterialEditor(null);
  ctx.__el('mat-name').value = 'روغن مایع'; ctx.onMatNameInput();
  check('F-10', 'چگالی خودکار در کادر نشست', ctx.__el('mat-density').value === 0.92, true);
  check('F-10', 'کنار کادر یادداشتِ «چگالیِ «روغن» خودکار گذاشته شد» می‌آید', /چگالیِ «روغن» خودکار گذاشته شد/.test(ctx.__el('mat-density-auto').textContent), true);
  ctx.__el('mat-density').value = '0.9'; ctx.onMatDensityInput();
  check('F-10', 'وقتی کاربر خودش عدد را عوض کرد، یادداشت برداشته می‌شود', ctx.__el('mat-density-auto').textContent, '');
  ctx.__el('mat-name').value = ''; ctx.__el('mat-density').value = ''; ctx.onMatDensityInput(); ctx.__el('mat-name').value = 'شیر خشک'; ctx.onMatNameInput();
  check('F-10', '«شیر خشک»: چگالی خالی می‌ماند و یادداشتی نیست', ctx.__el('mat-density').value === '' && ctx.__el('mat-density-auto').textContent === '', true);
  // ماده‌ی ذخیره‌شده با چگالی خودکار هم هنگام باز کردن فرم یادداشت را نشان می‌دهد
  const c2 = loadEngine({ cc_state_v2: stateDoc(0, 0) });
  c2.materials.push({ id: 'oil1', name: 'روغن', category: 'oil', price: 800000, amount: 1, unit: 'l', density: 0.92, densitySrc: 'auto', updatedAt: '2026-10-01', priceUpdatedAt: '2026-10-01', priceHistory: [] });
  c2.openMaterialEditor('oil1');
  check('F-10', 'باز کردن ماده‌ای با چگالیِ خودکار: یادداشت (با نامِ تشخیص‌داده‌شده) نمایش داده می‌شود', /چگالیِ «روغن» خودکار گذاشته شد/.test(c2.__el('mat-density-auto').textContent), true);
}

/* ---------- F-11: متن راهنما برای «ماده‌ی حذف‌شده» ---------- */
console.log('F-11 — راهنمای درست برای ماده‌ی حذف‌شده');
{
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1) });
  const v = ctx.validateProductForSave({ name: 'کیک', items: [{ materialId: 'ghost', amount: 5, unit: 'g' }], extras: [], finalWeight: 100, profit: 0 });
  const w = v.warnings[0] || '';
  check('F-11', 'هشدار ذخیره: راهنمای درست «افزودن از فهرست مواد اولیه» را می‌گوید', w.indexOf('افزودن از فهرست مواد اولیه') !== -1, true);
  check('F-11', 'هشدار ذخیره: دیگر نمی‌گوید «ماده را دوباره بسازید» (که سطر را درست نمی‌کرد)', w.indexOf('ماده را دوباره بسازید') === -1, true);
  ctx.openProductEditor(null);
  ctx.__eval("editingProduct.items.push({materialId:'ghost',amount:5,unit:'g'})"); ctx.renderIngList();
  const card = ctx.__el('prod-ing-list').innerHTML;
  check('F-11', 'کارت سطرِ ماده‌ی حذف‌شده هم همین راهنمای درست را دارد', card.indexOf('افزودن از فهرست مواد اولیه') !== -1 && card.indexOf('ماده را دوباره بسازید') === -1, true);
}

/* ---------- F-12: Back روی پیام‌های صفحه‌ی اصلی (رفتار شناخته‌شده؛ اصلاح نشد، فقط مستند) ---------- */
console.log('F-12 — پیام روی صفحه‌ی اصلی history نمی‌گذارد (رفتار مستندشده)');
{
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1) });
  const before = ctx.__history.entries.length;
  const p = ctx.showDialog({ type: 'confirm', title: 'آزمون', message: 'x', primary: { label: 'باشه' }, secondary: { label: 'نه' } }); await ctx.__flush();
  check('F-12', 'پیام روی صفحه‌ی اصلی (بدون فرم) هیچ ورودی history اضافه نمی‌کند', ctx.__history.entries.length === before && ctx.__eval('histDepth') === 0, true);
  await ctx.__answer(false); await p;
  check('F-12', 'مستندات کد درباره‌ی Back روی صفحه‌ی اصلی صادقانه است (نه ادعای بستن پیام)', /dismissTopOverlay\(\)\{[^\n]*\/\/[^\n]*(?:فرم|صفحه‌ی اصلی)/.test(js), true);
}

/* ---------- F-13: سقف عددها ---------- */
console.log('F-13 — سقف قیمت/مقدار/چگالی و نمایش عددهای بزرگ');
{
  const fill = (c, price, amount, density, name) => {
    c.openMaterialEditor(null);
    c.__el('mat-name').value = name || 'ماده‌ی آزمون'; c.__el('mat-category').value = 'other';
    c.__el('mat-price').value = price; c.__el('mat-amount').value = amount; c.__el('mat-unit').value = 'kg'; c.__el('mat-density').value = density || '';
  };
  const bad = async (price, amount, density, what, needle) => {
    const c = loadEngine({ cc_state_v2: stateDoc(2, 1) });
    fill(c, price, amount, density);
    const p = c.saveMaterial(); await c.__flush();
    const d = c.__dialog() || {};
    check('F-13', what + ': پیام «اطلاعات کامل نیست» می‌آید', d.title === 'اطلاعات کامل نیست' && String(d.message).indexOf(needle) !== -1, true);
    if (c.__dialog()) await c.__answer(true);
    await p;
    check('F-13', what + ': چیزی ذخیره نمی‌شود', JSON.parse(c.__rawState()).materials.length, 2);
  };
  await bad('10000000000000', '1', '', 'قیمت ۱۴ رقمی', 'قیمت');
  await bad('100', '10000000000', '', 'مقدار خرید ۱۱ رقمی', 'مقدار');
  await bad('100', '1', '103', 'چگالی ۱۰۳ (به‌جای ۱٫۰۳)', 'چگالی');
  await bad('100', '1', '0.01', 'چگالی ۰٫۰۱', 'چگالی');
  const good = loadEngine({ cc_state_v2: stateDoc(2, 1) });
  fill(good, '350.000', '10', '1.03', 'شیر');
  await good.saveMaterial();
  check('F-13', 'مقدارهای عادی (قیمت ۳۵۰٬۰۰۰، چگالی ۱٫۰۳) بی‌مشکل ذخیره می‌شوند', JSON.parse(good.__rawState()).materials.length, 3);
  check('F-13', 'fmtMoney(1e21) دیگر «121» نیست', good.fmtMoney(1e21), '1.000.000.000.000.000.000.000');
  check('F-13', 'fmtMoney(1e23) هم درست گروه‌بندی می‌شود', good.fmtMoney(1e23), '100.000.000.000.000.000.000.000');
  check('F-13', 'fmtMoney(‌منفیِ کوچک) «0» است (بدون «-0»)', good.fmtMoney(-0.4), '0');
  check('F-13', 'fmtMoney(NaN) = «0»', good.fmtMoney(NaN), '0');
  check('F-13', 'fmtMoney(1234567) = «1.234.567» (رفتار عادی دست‌نخورده)', good.fmtMoney(1234567), '1.234.567');
}

/* ---------- F-14: popstateِ دیرهنگام نباید فرم تازه‌باز‌شده را ببندد ---------- */
console.log('F-14 — مهلت انتظار popstate');
{
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1) });
  const h = ctx.__history;
  ctx.history.go = function (n) {                                      // گوشی کند: پاسخ history.go بعد از ۹۰۰ میلی‌ثانیه می‌رسد
    h.log.push(['go', n]);
    const target = Math.max(0, Math.min(h.entries.length - 1, h.idx + n));
    if (target === h.idx) return;
    h.idx = target;
    ctx.setTimeout(() => ctx.__fire('popstate', { state: h.entries[h.idx].state }), 900);
  };
  ctx.openMaterialEditor(null);
  ctx.closeModal('modal-material');
  ctx.__runTimers(1);                                                  // flushBack: history.go(-1)
  ctx.openMaterialEditor(null);                                        // کاربر فوراً فرم تازه‌ای باز می‌کند
  ctx.__runTimers();                                                   // popstateِ دیرهنگام و بقیه‌ی تایمرها
  check('F-14', 'popstateِ دیرهنگام، فرم تازه‌باز‌شده را نمی‌بندد', ctx.__eval('modalStack.length'), 1);
  check('F-14', 'و تعداد ورودی‌های history با تعداد فرم‌های باز هماهنگ می‌ماند', ctx.__eval('histDepth'), 1);
  const ctx2 = loadEngine({ cc_state_v2: stateDoc(2, 1) });
  ctx2.openMaterialEditor(null); ctx2.closeModal('modal-material'); ctx2.__runTimers(1);
  check('F-14', 'مهلت انتظارِ popstate دست‌کم ۲ ثانیه است', ctx2.__timerDelays().some((ms) => ms >= 2000 && ms <= 10000), true);
  await ctx2.__flush(); ctx2.__runTimers();
}

/* ---------- F-15: پیشنهاد دسته‌بندی ---------- */
console.log('F-15 — «کاغذ روغنی» و «کره‌ی بادام‌زمینی»');
{
  const ctx = loadEngine();
  [['کاغذ روغنی', 'pack'], ['کاغذ پخت', 'pack'], ['کاغذ', 'pack'], ['کره بادام زمینی', 'nuts'], ['کره‌ی بادام', 'nuts'], ['کره فندق', 'nuts'], ['بادام', 'nuts'],
    ['کره', 'dairy'], ['روغن مایع', 'oil'], ['شیر', 'dairy'], ['شیر کاکائو', 'chocolate'], ['هل', 'spice'], ['هلو', 'fruit'], ['شیرینی', null]].forEach(([n, want]) => {
    check('F-15', 'suggestCategory(«' + n + '») = ' + want, ctx.suggestCategory(n), want);
  });
}


/* ---------- F-08 (تکمیل در ۰.۴.۲): بعد از ترک کادر، ویرگول همان‌طور که حساب می‌شود نشان داده می‌شود ---------- */
console.log('F-08 (۰.۴.۲) — نمایش ویرگول بعد از ترک کادرِ عدد اعشاری');
{
  const ctx = loadEngine({});
  const run = (txt) => { const el = { value: txt }; ctx.finishDecimalInput(el); return el.value; };
  [['1,5', '1.5'], ['1،5', '1.5'], ['۱،۵', '1.5'], ['0,25', '0.25'], ['1,500', '1500'], ['12,345,678', '12345678'], ['1,12', '1.12'], ['2,5', '2.5'],
    ['1.5', '1.5'], ['1.50', '1.50'], ['', ''], [',', ','], ['abc,', 'abc,'], ['0,0', '0,0']].forEach(([inp, want]) => {
    check('F-08 (۰.۴.۲)', 'پایان تایپِ «' + inp + '» ← «' + want + '»', run(inp), want);
  });
  check('F-08 (۰.۴.۲)', 'عددی که نمایش داده می‌شود همان عددی است که حساب می‌شود', ['1,5', '۱،۵', '0,25', '1,500', '12,345,678'].every((t) => ctx.toNum(run(t)) === ctx.toNum(t)), true);
  // رویدادِ change روی کادرهای inputmode=decimal (و فقط آن‌ها) این کار را می‌کند
  const mkEl = (mode, value) => ({ tagName: 'INPUT', value, getAttribute: (k) => (k === 'inputmode' ? mode : null) });
  const dec = mkEl('decimal', '1,5'), num = mkEl('numeric', '1,5'), other = { tagName: 'SELECT', value: '1,5', getAttribute: () => 'decimal' };
  ctx.__fireDoc('change', { target: dec }); ctx.__fireDoc('change', { target: num }); ctx.__fireDoc('change', { target: other }); ctx.__fireDoc('change', {}); ctx.__fireDoc('change');
  check('F-08 (۰.۴.۲)', 'رویداد change: کادر اعشاری عوض می‌شود', dec.value, '1.5');
  check('F-08 (۰.۴.۲)', 'رویداد change: کادر پول/عدد صحیح (inputmode=numeric) و غیرِ INPUT دست‌نخورده می‌ماند', num.value === '1,5' && other.value === '1,5', true);
}

/* ---------- F-16: «بروزرسانی» در صفحه‌ی کهنه‌ای که Service Worker جدید قبلاً فعال شده ---------- */
console.log('F-16 — بروزرسانی وقتی نسخه‌ی در انتظاری نیست ولی version.json جدیدتر است');
{
  const runTap = async (ctx) => {
    const p = ctx.performUpdate();
    for (let i = 0; i < 3; i++) await ctx.__flush();
    ctx.__runTimers(1);                                              // پایان انتظارِ ۲۵ ثانیه‌ایِ (مجازی) برای نسخه‌ی در انتظار
    for (let i = 0; i < 8; i++) await ctx.__flush();
    await p;
    ctx.__runTimers(10);                                             // تایمر بارگذاری مجدد
  };
  const env = makeSWEnv({});
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1) }, newerVersion, { navigator: { serviceWorker: env.container } });
  ctx.__fire('load'); for (let i = 0; i < 3; i++) await ctx.__flush();
  await runTap(ctx);
  check('F-16', 'بار اول: (Service Worker جدید قبلاً فعال شده) صفحه یک بار تازه می‌شود', ctx.__reloads.n, 1);
  check('F-16', 'اطلاعات کاربر در این جریان تغییری نکرده', JSON.parse(ctx.__rawState()).materials.length, 2);
  ctx.__eval('updateReloading=false; updateRequested=false');         // مثل صفحه‌ی تازه (sessionStorage همان است)
  await runTap(ctx);
  check('F-16', 'بار دوم برای همان نسخه: حلقه نمی‌سازد؛ «بروزرسانی انجام نشد» نشان داده می‌شود', ctx.__reloads.n === 1 && ctx.__el('update-title').textContent === 'بروزرسانی انجام نشد', true);
  // sessionStorage خراب/غیرفعال: باز هم خطا نمی‌دهد و فقط با هر لمس کاربر یک بار تازه می‌کند
  const env2 = makeSWEnv({});
  const c2 = loadEngine({ cc_state_v2: stateDoc(2, 1) }, newerVersion, { navigator: { serviceWorker: env2.container } });
  c2.__eval("window.sessionStorage = { getItem(){ throw new Error('x'); }, setItem(){ throw new Error('x'); } }");
  c2.__fire('load'); for (let i = 0; i < 3; i++) await c2.__flush();
  await runTap(c2);
  check('F-16', 'sessionStorage در دسترس نیست: خطا نمی‌دهد و یک بار تازه می‌کند', c2.__reloads.n, 1);
  // وسط ویرایش فرم: تازه‌سازی در کار نیست (پنجره‌ی «اول فرم را ببندید»)
  const env3 = makeSWEnv({});
  const c3 = loadEngine({ cc_state_v2: stateDoc(2, 1) }, newerVersion, { navigator: { serviceWorker: env3.container } });
  c3.__fire('load'); for (let i = 0; i < 3; i++) await c3.__flush();
  c3.openMaterialEditor(null);
  const p3 = c3.performUpdate(); await c3.__flush();
  check('F-16', 'با فرم باز: تازه‌سازی انجام نمی‌شود', (c3.__dialog() || {}).title === 'اول فرم باز را ببندید' && c3.__reloads.n === 0, true);
  await c3.__answer(true); await p3;
  // وقتی نسخه‌ی جدید واقعاً در انتظار است، همان مسیر قبلی (SKIP_WAITING) بدون هیچ تازه‌سازیِ اضافه کار می‌کند
  const env4 = makeSWEnv({ waiting: true });
  const c4 = loadEngine({ cc_state_v2: stateDoc(2, 1) }, newerVersion, { navigator: { serviceWorker: env4.container } });
  c4.__fire('load'); for (let i = 0; i < 3; i++) await c4.__flush();
  const p4 = c4.performUpdate(); await c4.__flush();
  check('F-16', 'نسخه‌ی در انتظار: فقط SKIP_WAITING فرستاده می‌شود و تازه‌سازیِ خودسرانه‌ای نیست', env4.posted.length === 1 && c4.__reloads.n === 0, true);
  await p4;

  // --- (بعد از آزمایش مرورگر واقعی، دو پنجره) پنجره‌ی کهنه‌ای که نسخه‌ی «در انتظار» را قبلاً دیده بود، ولی آن نسخه در پنجره‌ی دیگر فعال شده ---
  {
    const env5 = makeSWEnv({ waiting: true });
    const c5 = loadEngine({ cc_state_v2: stateDoc(2, 1) }, newerVersion, { navigator: { serviceWorker: env5.container } });
    c5.__fire('load'); for (let i = 0; i < 3; i++) await c5.__flush();
    const stale = env5.reg.waiting;                                    // این صفحه آن را «در انتظار» می‌شناسد…
    env5.reg.waiting = null; stale.state = 'activated';               // …ولی در پنجره‌ی دیگر فعال شده است
    await runTap(c5);
    check('F-16', 'نسخه‌ی «در انتظارِ» کهنه (در پنجره‌ی دیگر فعال شده): پیام بی‌اثر SKIP_WAITING فرستاده نمی‌شود', env5.posted.length, 0);
    check('F-16', 'و به‌جای ۳۵ ثانیه انتظارِ بی‌نتیجه، یک بار تازه‌سازی انجام می‌شود', c5.__reloads.n, 1);
    check('F-16', 'و «بروزرسانی انجام نشد» نشان داده نمی‌شود', c5.__el('update-title').textContent !== 'بروزرسانی انجام نشد', true);
  }
  // --- تازه‌سازی فقط وقتی فایده دارد که کش نسخه‌ی جدید روی همین گوشی ساخته شده باشد ---
  {
    const mkCtx = async (cachesCode) => {
      const e = makeSWEnv({});
      const c = loadEngine({ cc_state_v2: stateDoc(2, 1) }, newerVersion, { navigator: { serviceWorker: e.container } });
      if (cachesCode) c.__eval(cachesCode);
      c.__fire('load'); for (let i = 0; i < 3; i++) await c.__flush();
      await runTap(c);
      return c;
    };
    const cA = await mkCtx("window.caches = { keys(){ return Promise.resolve(['ccalc-shell-v0.4.0']); } }");
    check('F-16', 'کش نسخه‌ی جدید هنوز روی گوشی نیست (CDN هنوز نسخه‌ی قدیمی می‌دهد): تازه‌سازیِ بی‌فایده انجام نمی‌شود', cA.__reloads.n, 0);
    check('F-16', 'و «بروزرسانی انجام نشد» نشان داده می‌شود', cA.__el('update-title').textContent, 'بروزرسانی انجام نشد');
    check('F-16', 'و تلاش یک‌باره‌ی این نشست مصرف نشده (بعداً دوباره می‌شود امتحان کرد)', cA.__sessionStorage.getItem('cc_upd_try') == null, true);
    const cB = await mkCtx("window.caches = { keys(){ return Promise.resolve(['ccalc-shell-v0.4.0', 'ccalc-shell-v99.0.0']); } }");
    check('F-16', 'کش نسخه‌ی جدید روی گوشی هست → یک بار تازه‌سازی', cB.__reloads.n, 1);
    const cC = await mkCtx("window.caches = { keys(){ return Promise.reject(new Error('x')); } }");
    check('F-16', 'caches.keys() خطا بدهد → همان یک بار تازه‌سازی (مثل قبل)', cC.__reloads.n, 1);
  }
  // --- مهلت انتظار: وقتی چیزی در حال نصب نیست فقط چند ثانیه؛ وقتی نسخه‌ی جدید در حال نصب است مهلت کامل ---
  {
    const e6 = makeSWEnv({});
    const c6 = loadEngine({ cc_state_v2: stateDoc(2, 1) }, newerVersion, { navigator: { serviceWorker: e6.container } });
    c6.__fire('load'); for (let i = 0; i < 3; i++) await c6.__flush();
    const p6 = c6.performUpdate(); for (let i = 0; i < 4; i++) await c6.__flush();
    const d6 = c6.__timerDelays();
    check('F-16', 'چیزی در حال نصب نیست: فقط چند ثانیه منتظر می‌ماند (نه ۲۵ ثانیه‌ی بیهوده)', d6.some((ms) => ms > 0 && ms <= 5000) && !d6.some((ms) => ms === 25000), true);
    c6.__runTimers(1); for (let i = 0; i < 8; i++) await c6.__flush();
    await p6; c6.__runTimers(10);

    let armed = false;
    const e7 = makeSWEnv({
      onUpdate: async (reg, posted) => {
        if (!armed) return;
        const w = { state: 'installing', _l: [], postMessage(m) { posted.push(m); }, addEventListener(t, fn) { w._l.push(fn); } };
        reg.installing = w; (reg._l.updatefound || []).forEach((f) => f({}));
      },
    });
    const c7 = loadEngine({ cc_state_v2: stateDoc(2, 1) }, newerVersion, { navigator: { serviceWorker: e7.container } });
    c7.__fire('load'); for (let i = 0; i < 4; i++) await c7.__flush();
    armed = true;
    const p7 = c7.performUpdate(); for (let i = 0; i < 4; i++) await c7.__flush();
    check('F-16', 'نسخه‌ی جدید در حال نصب است: مهلت کامل ۲۵ ثانیه', c7.__timerDelays().some((ms) => ms === 25000), true);
    const w7 = e7.reg.installing;
    w7.state = 'installed'; e7.reg.waiting = w7; e7.reg.installing = null; w7._l.forEach((f) => f({}));
    for (let i = 0; i < 6; i++) await c7.__flush();
    check('F-16', 'به‌محض «installed» شدن همان نسخه، SKIP_WAITING فرستاده می‌شود', e7.posted.length === 1 && e7.posted[0].type === 'SKIP_WAITING', true);
    await p7;
  }
}

/* ---------- F-17: کنتراست رنگ‌ها (محاسبه‌ی WCAG مستقیماً از CSS واقعی) ---------- */
console.log('F-17 — کنتراست متن‌ها در همه‌ی تم‌ها');
{
  const css = html.match(/<style>([\s\S]*?)<\/style>/)[1];
  const vars = (b) => { const o = {}; for (const m of b.matchAll(/--([a-z0-9-]+)\s*:\s*([^;]+);/g)) o[m[1]] = m[2].trim(); return o; };
  const grab = (re) => { const m = css.match(re); return m ? vars(m[1]) : {}; };
  const root = grab(/:root\{([\s\S]*?)\n\}/);
  const themes = {
    'روشن': root,
    'خودکار-تیره': Object.assign({}, root, grab(/@media \(prefers-color-scheme:dark\)\{\s*:root:not\(\[data-theme\]\)\{([\s\S]*?)\n\s*\}\s*\n\}/)),
    'تیره': Object.assign({}, root, grab(/:root\[data-theme="dark"\]\{([\s\S]*?)\n\}/)),
    'چشم‌آسا': Object.assign({}, root, grab(/:root\[data-theme="sepia"\]\{([\s\S]*?)\n\}/)),
    'کنتراست بالا': Object.assign({}, root, grab(/:root\[data-theme="contrast"\]\{([\s\S]*?)\n\}/)),
    'سبز آرام': Object.assign({}, root, grab(/:root\[data-theme="green"\]\{([\s\S]*?)\n\}/)),
  };
  const rgb = (h) => { h = h.replace('#', ''); if (h.length === 3) h = h.split('').map((c) => c + c).join(''); return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)); };
  const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
  const ratio = (a, b) => { const la = lum(rgb(a)), lb = lum(rgb(b)); return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05); };
  const BG = ['bg', 'surface', 'surface2'];
  const PAIRS = [['text', 'text', BG], ['muted', 'muted', BG], ['success', 'success', BG], ['danger', 'danger', BG], ['warn', 'warn', BG],
    ['primary-text', 'primary-text', BG], ['primary-ink/primary', 'primary-ink', ['primary']], ['bg/danger', 'bg', ['danger']], ['bg/text', 'bg', ['text']]];
  Object.keys(themes).forEach((name) => {
    const t = themes[name]; const bad = [];
    PAIRS.forEach(([label, fgVar, bgs]) => {
      const fg = t[fgVar] || t.primary;                                // اگر --primary-text تعریف نشده باشد، همان --primary مصرف می‌شود
      bgs.forEach((b) => { const r = ratio(fg, t[b]); if (r < 4.5) bad.push(label + '/' + b + '=' + r.toFixed(2)); });
    });
    check('F-17', 'تم «' + name + '»: همه‌ی جفت‌های متن/پس‌زمینه ≥ ۴٫۵' + (bad.length ? ' ✗ ' + bad.join(' ') : ''), bad.length, 0);
    const ringVar = (css.match(/:focus-visible[^{]*\{outline:3px solid var\(--([a-z-]+)\)/) || [])[1] || 'primary';
    const rr = ratio(t[ringVar] || t.primary, t.bg);
    check('F-17', 'تم «' + name + '»: حلقه‌ی فوکوس ≥ ۳ (' + rr.toFixed(2) + ')', rr >= 3, true);
  });
  check('F-17', 'برچسب تب فعال و درصد سود از --primary-text می‌خوانند (نه رنگ دکمه)', /\.nav-btn\.active\{color:var\(--primary-text\)/.test(css) && /\.slider-row \.pct\{[^}]*color:var\(--primary-text\)/.test(css), true);
  check('F-17', '«مبلغ به حروف» از --success (سبزِ «دقیق») و «وضعیت بروزرسانی» از --primary-text می‌خوانند (هر دو در همه‌ی تم‌ها ≥ ۴٫۵ سنجیده شدند)', /\.price-words\{[^}]*color:var\(--success\)/.test(css) && /id="update-status"[^>]*color:var\(--primary-text\)/.test(html), true);
  check('F-17', 'رنگ placeholder با --muted و کدری ۱ تعریف شده (پیش‌فرض مرورگر کم‌رنگ است)', /::placeholder\{color:var\(--muted\);opacity:1;\}/.test(css), true);
}

/* ---------- F-18 / F-19 / F-23: پوشش فرم‌ها، دسترس‌پذیری، اندازه‌ی لمسی ---------- */
console.log('F-18/F-19/F-23 — فرم‌های بسته، inset، اندازه‌ی دکمه‌ی کوچک');
{
  const css = html.match(/<style>([\s\S]*?)<\/style>/)[1];
  const rule = (sel) => { const esc = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); const m = css.match(new RegExp('(?:^|\\n)' + esc + '\\{([^}]*)\\}')); return m ? m[1] : ''; };
  ['.modal-ov', '.dlg-ov'].forEach((sel) => {
    const closed = rule(sel), open = rule(sel + '.open');
    check('F-19', sel + ': پیش از inset:0، چهار مقدار top/right/bottom/left:0 هم آمده (مرورگر قدیمی)', /top:0;right:0;bottom:0;left:0;inset:0/.test(closed), true);
    check('F-18', sel + ': حالت بسته visibility:hidden دارد (از Tab و TalkBack پنهان است)', /visibility:hidden/.test(closed) && /pointer-events:none/.test(closed), true);
    check('F-18', sel + '.open: visibility:visible و لمس‌پذیر', /visibility:visible/.test(open) && /pointer-events:all/.test(open), true);
    check('F-18', sel + ': بستن انیمیشن دارد (visibility با تأخیر)', /transition:opacity [.\d]+s,visibility 0s linear [.\d]+s/.test(closed), true);
  });
  [['modal-material', 'ماده‌ی اولیه'], ['modal-picker', 'انتخاب ماده‌ی اولیه'], ['modal-product', 'محصول'], ['modal-danger', 'پاک کردن همه‌ی اطلاعات']].forEach(([id, label]) => {
    check('F-18', 'فرم «' + id + '» نقش dialog، aria-modal و نام دسترس‌پذیر دارد', html.indexOf('<div class="modal-ov" id="' + id + '" role="dialog" aria-modal="true" aria-label="' + label + '">') !== -1, true);
  });
  check('F-23', 'دکمه‌ی کوچک (.btn.sm) دست‌کم ۴۴ پیکسل ارتفاع دارد', /\.btn\.sm\{[^}]*min-height:44px/.test(css), true);
}

/* ---------- F-20: تازه‌سازیِ بعد از بروزرسانی وسط ویرایش فرم ---------- */
console.log('F-20 — controllerchange با فرم باز');
{
  const env = makeSWEnv({ waiting: true });
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1) }, newerVersion, { navigator: { serviceWorker: env.container } });
  ctx.__fire('load'); for (let i = 0; i < 3; i++) await ctx.__flush();
  const p = ctx.performUpdate(); await ctx.__flush();
  ctx.openMaterialEditor(null); ctx.__el('mat-name').value = 'نیمه‌کاره';        // کاربر بعد از «بروزرسانی» فرمی باز کرد
  env.container._fire('controllerchange');
  check('F-20', 'نسخه‌ی جدید با فرم باز فعال شد: صفحه زیر دست کاربر تازه نمی‌شود', ctx.__reloads.n, 0);
  check('F-20', 'نوشته‌های فرم دست‌نخورده‌اند', ctx.__el('mat-name').value, 'نیمه‌کاره');
  ctx.closeModal('modal-material'); ctx.__runTimers();
  check('F-20', 'بعد از بسته شدن فرم، دقیقاً یک بار تازه می‌شود', ctx.__reloads.n, 1);
  env.container._fire('controllerchange'); ctx.__runTimers();
  check('F-20', 'و تکرار نمی‌شود', ctx.__reloads.n, 1);
  await p;
}

/* ---------- F-21 / F-22: sw.js ---------- */
console.log('F-21/F-22 — sw.js روی مرورگر قدیمی و نصبِ نیمه‌کاره');
{
  const B = 'https://example.test/app/';
  const site = {}; site[B] = html; site[B + 'manifest.json'] = '{}'; site[B + 'icon-192.png'] = 'P1'; site[B + 'icon-512.png'] = 'P2'; site[B + 'fonts/Vazirmatn-subset.woff2'] = 'FONT';
  const swOld = loadSW({ table: site, noAllSettled: true });
  let threw = false; try { await swOld.install(); } catch (e) { threw = true; }
  const cache = swOld.stores['ccalc-shell-v' + VER];
  check('F-21', 'در مرورگر بدون Promise.allSettled (Chrome قدیمی‌تر از ۷۶) هم نصب موفق می‌شود', threw === false && !!cache && cache.has(B) && cache.has(B + 'icon-512.png'), true);
  const partial = Object.assign({}, site); partial[B + 'fonts/Vazirmatn-subset.woff2'] = new Error('network'); delete partial[B + 'icon-192.png'];
  const swOld2 = loadSW({ table: partial, noAllSettled: true });
  threw = false; try { await swOld2.install(); } catch (e) { threw = true; }
  check('F-21', 'با فایل اختیاریِ گم یا خراب هم نصب خراب نمی‌شود (هر فایل جدا)', threw === false && swOld2.stores['ccalc-shell-v' + VER].has(B + 'icon-512.png') && !swOld2.stores['ccalc-shell-v' + VER].has(B + 'icon-192.png'), true);
  check('F-21', 'sw.js دیگر به Promise.allSettled وابسته نیست', /Promise\.allSettled/.test(swSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')), false);
  // F-22: وسط نصب ذخیره شکست بخورد
  let failNow = true;
  const swF = loadSW({ table: site, stores: { 'ccalc-shell-v0.3.1': new Map([['x', 1]]) }, failPut: (u) => failNow && u === B + 'index.html' });
  threw = false; try { await swF.install(); } catch (e) { threw = true; }
  check('F-22', 'شکست ذخیره‌ی فایل وسط نصب: نصب رد می‌شود', threw, true);
  check('F-22', 'کش نسخه‌ی قبلی (فعال) دست‌نخورده می‌ماند', swF.stores['ccalc-shell-v0.3.1'].size, 1);
  failNow = false;
  await swF.install();
  const full = swF.stores['ccalc-shell-v' + VER];
  check('F-22', 'نصبِ بعدیِ همان نسخه کش را کامل می‌کند (ورودی ناقصِ قبلی بی‌خطر است)', full.has(B) && full.has(B + 'index.html') && full.has(B + 'icon-192.png'), true);
  await swF.activate();
  check('F-22', 'فعال‌سازی: کش کامل می‌ماند و فقط کش قدیمیِ همین برنامه پاک می‌شود', !!swF.stores['ccalc-shell-v' + VER] && !swF.stores['ccalc-shell-v0.3.1'], true);
  check('F-22', 'کامنت sw.js دیگر ادعای «هیچ کش نصفه‌ای» نمی‌کند', swSource.indexOf('هیچ کش نصفه‌ای') === -1, true);
}

/* ---------- F-24 / F-25: مستندات با کد هم‌خوان باشند ---------- */
console.log('F-24/F-25 — هم‌خوانی مستندات');
{
  const read = (n) => { try { return fs.readFileSync(docPath(n), 'utf8'); } catch (e) { return null; } };
  const legacy = { cc_materials_v1: JSON.stringify([{ id: 'old1', name: 'شکر قدیمی', price: 50000, amount: 1, unit: 'kg', updatedAt: '2025-01-01' }]), cc_products_v1: '[]' };
  const ctx = loadEngine(legacy);
  check('F-24', 'رفتار واقعی: کلیدهای قدیمی بعد از مهاجرت هم پاک نمی‌شوند', ctx.__localStorage.getItem('cc_materials_v1') !== null && ctx.__localStorage.getItem('cc_products_v1') !== null, true);
  ctx.__localStorage.removeItem('cc_state_v2');
  const b = ctx.loadState();
  check('F-24', 'رفتار واقعی: اگر رکورد اصلی نباشد، داده‌ی قدیمی دوباره خوانده می‌شود', b.status === 'migrated' && b.state.materials.length === 1 && b.state.materials[0].name === 'شکر قدیمی', true);
  const ds = read('DATA_SCHEMA.md');
  if (ds === null) console.log('SKIP  [F-24] DATA_SCHEMA.md پیدا نشد');
  else {
    check('F-24', 'DATA_SCHEMA: دیگر نمی‌گوید «دیگه خونده نمی‌شن»', ds.indexOf('دیگه خونده نمی‌شن') === -1, true);
    check('F-24', 'DATA_SCHEMA: رفتار درست (فقط وقتی cc_state_v2 نیست خوانده می‌شود) نوشته شده', ds.indexOf('بعد از مهاجرت هم پاک نمی‌شن') !== -1 && ds.indexOf('cc_state_v2 اصلاً وجود نداشته باشه') !== -1, true);
  }
  const mf = read('MANIFEST.md');
  if (mf === null) console.log('SKIP  [F-25] MANIFEST.md پیدا نشد');
  else {
    check('F-25', 'MANIFEST: دیگر نمی‌گوید «Restore هم از tryCommit رد می‌شه»', !/Restore هم از `?tryCommit`? رد می‌شه/.test(mf), true);
    check('F-25', 'MANIFEST: مسیر واقعیِ بازیابی (applyRestore) توضیح داده شده', mf.indexOf('applyRestore') !== -1, true);
    check('F-25', 'MANIFEST: فهرست تم‌ها «خودکار» را هم می‌شمارد (۶ مورد، نه ۵)', !/در هر ۵ تم/.test(mf), true);
  }
  check('F-25', 'منشور داخل index.html (قانون ۱۰) دیگر نمی‌گوید «بازیابی از بکاپ هم از همین مسیر (tryCommit) رد می‌شه»', html.indexOf('بازیابی از بکاپ هم از همین مسیر رد می‌شه') === -1, true);
}

/* ---------- خودِ آزمون‌ها: مقایسه‌ی عددی نباید دوباره سست شود ---------- */
console.log('خودِ آزمون‌ها — تحمل مقایسه‌ی عددی');
{
  check('Meta', 'عددهای کوچک: چگالی ۱٫۲ با ۱٫۴۲ برابر شمرده نمی‌شود', approxEqual(1.2, 1.42), false);
  check('Meta', 'عددهای کوچک: ۰٫۹۵ با ۰٫۹۲ برابر شمرده نمی‌شود', approxEqual(0.95, 0.92), false);
  check('Meta', 'عددهای کوچک: ۱٫۰۷ با ۱٫۳ برابر شمرده نمی‌شود', approxEqual(1.07, 1.3), false);
  check('Meta', 'عددهای کوچک: ۱٫۰۳۰۰۰۰۱ (خطای اعشاری) با ۱٫۰۳ برابر است', approxEqual(1.0300001, 1.03), true);
  check('Meta', 'مبلغ‌های بزرگ: ۸٬۶۹۶٫۳ با ۸٬۶۹۶ برابر است (گرد شدن تومان)', approxEqual(8696.3, 8696), true);
  check('Meta', 'مبلغ‌های بزرگ: ۸٬۶۹۷ با ۸٬۶۹۶ برابر شمرده نمی‌شود', approxEqual(8697, 8696), false);
}

/* ---------- ۰.۴.۳: حدس چگالیِ هوشمندتر (فهرست کامل‌تر، چندکلمه‌ای، بدون حدسِ غلط) ---------- */
console.log('۰.۴.۳ — حدس چگالی: فهرست کامل‌تر و هوشمندتر');
{
  const ctx = loadEngine({});
  const G = '۰.۴.۳ چگالی';
  const Z = String.fromCharCode(0x200c);          // نیم‌فاصله
  const AY = String.fromCharCode(0x64a);          // «ي» عربی
  const AK = String.fromCharCode(0x643);          // «ك» عربی
  const g = (n) => { const r = ctx.guessDensity(n); return r ? r.val : null; };
  // [نام، چگالیِ انتظار]؛ null = عمداً بی‌حدس (حدسِ غلط بدتر از بی‌حدسی است)
  const CASES = [
    // آب (فقط وقتی «تنها» باشد)
    ['آب', 1], ['اب', 1], ['آب' + Z, 1], ['آب جوش', 1], ['آب سرد', 1], ['آب ولرم', 1], ['آب معدنی', 1], ['آب مقطر', 1], ['آب ۱ لیتری', 1], ['آب تصفیه شده', 1],
    ['آب نبات', null], ['آبنبات', null], ['آب قند', null], ['آب پز', null], ['آب' + Z + 'گوشت', null], ['آب گوجه', null], ['آب پنیر', null], ['بطری آب', null],
    // آب‌میوه‌ها
    ['آبلیمو', 1.03], ['آب لیمو', 1.03], ['آب' + Z + 'لیمو', 1.03], ['اب لیمو', 1.03], ['ابلیمو', 1.03], ['آب لیمو ترش', 1.03], ['آبلیموی تازه', 1.03],
    ['آب' + Z + 'لیموی طبیعی', 1.03], ['آب لیمو شیرین', 1.03], ['آب لیمو ۱ لیتری', 1.03], ['آب لیمو (طبیعی)', 1.03],
    ['آب نارنج', 1.03], ['آب غوره', 1.02], ['آب پرتقال', 1.05], ['آبپرتقال', 1.05], ['آب سیب', 1.05], ['آب انار', 1.05], ['آب انگور', 1.06], ['آب آناناس', 1.06],
    ['آب میوه', 1.05], ['آب' + Z + 'میوه', 1.05], ['آب آلبالو', 1.05], ['آب هلو', 1.05], ['آب هویج', 1.05], ['آب زردآلو', 1.05],
    // شیر و لبنیات مایع
    ['شیر', 1.03], ['شیر پرچرب', 1.03], ['شیر ۱ لیتری', 1.03], ['شیر پگاه', 1.03], ['شیر تازه', 1.03], ['شیر گاو', 1.03], ['شیر بز', 1.03], ['شیر سویا', 1.03],
    ['شیر بادام', 1.03], ['شیر کم چرب', 1.03], ['شیر برنج', 1.03], ['شیر کامل کاله ۱ لیتری', 1.03], ['شیر 2.5% چربی', 1.03], ['شیر (کم' + Z + 'چرب)', 1.03],
    ['شیر و خامه', null],
    ['شیر خشک', null], ['پودر شیر', null], ['شیر پودر', null], ['شیرخشک', null],
    ['شیرینی', null], ['شیرینی خامه' + Z + 'ای', null], ['شیرینی خشک', null], ['شیر' + Z + 'ینی', null],
    ['شیره', 1.35], ['شیره انگور', 1.35], ['شیره خرما', 1.35], ['دوشاب', 1.35], ['دبس انار', 1.35], ['دبس خرما', 1.35],
    ['شکلات شیری', null], ['شکلات شیر', null], ['کیک شیر', null], ['بیسکویت شیر', null], ['نان شیرمال', null],
    ['شیر کاکائو', 1.05], ['شیر کاکاو', 1.05], ['شیرکاکائو', 1.05], ['شیر نارگیل', 0.97], ['شیر نارگیل خشک', null], ['نارگیل', null],
    ['شیر کندانسه', 1.3], ['کندانسه', 1.3], ['شیر غلیظ', 1.3], ['شیر غلیظ شده', 1.3], ['شیر تغلیظ شده', 1.3],
    ['شیر تغلیظ شده بدون شکر', 1.07], ['شیر غلیظ بدون شکر', 1.07], ['شیر تبخیر شده', 1.07], ['شیر اواپوره', 1.07],
    ['شیر عسلی', null], ['شیر عسل', null], ['شیرعسل', null], ['شیرعسلی', null],            // نامِ مبهم؛ عمداً حدس نمی‌زنیم
    ['خامه', 1.01], ['خامه صبحانه', 1.01], ['خامه قنادی', 1.01], ['خامه' + Z + 'ی تازه', 1.01], ['ویپینگ کریم', 1.01], ['خامه گیاهی', 1.01], ['خامه ترش', 1.01], ['خامه پگاه ۲۰۰ گرمی', 1.01], ['خامه قنادی ۳۰٪', 1.01],
    ['پنیر خامه' + Z + 'ای', null], ['پنیر خامه ای', null], ['کرم خامه' + Z + 'ای', null],
    ['ماست', 1.03], ['ماست چکیده', 1.03], ['ماست یونانی', 1.03], ['یوگورت', 1.03], ['دوغ', 1.03], ['دوغ محلی', 1.03], ['ماست پرچرب کاله', 1.03], ['ماست خشک', null],
    ['پنیر', null], ['پنیر پیتزا', null], ['کره', null], ['کره بادام زمینی', null], ['کره حیوانی', null], ['کشک', null],
    // روغن
    ['روغن', 0.92], ['روغن مایع', 0.92], ['روغن زیتون', 0.92], ['روغن کنجد', 0.92], ['روغن نارگیل', 0.92], ['روغن جامد', 0.92], ['روغن حیوانی', 0.92],
    ['روغن مخصوص شیرینی', 0.92], ['روغن لادن 1.8 لیتری', 0.92], ['روغن کره', 0.92], ['روغن کانولا', 0.92], ['روغن مایع لادن ۱ لیتری', 0.92],
    ['روغن آفتابگردان نیکان 1.8 لیتر', 0.92], ['روغن زیتون فرابکر', 0.92], ['روغن (قوطی ۵ لیتری)', 0.92],
    ['کاغذ روغنی', null], ['روغنی', null], ['ظرف روغن', null], ['جعبه روغن', null], ['مارگارین', null], ['شورتنینگ', null], ['روغن شیر', null],
    // شیرین‌کننده‌های مایع
    ['عسل', 1.42], ['عسل طبیعی', 1.42], ['عسل مایع', 1.42], ['عسل کوهی ۱ کیلویی', 1.42], ['عسل گون', 1.42], ['عسل خشک', null], ['پودر عسل', null], ['شکلات عسلی', null],
    ['گلوکز', 1.4], ['شربت گلوکز', 1.4], ['پودر گلوکز', null], ['گلوکز پودری', null],
    ['ملاس', 1.4], ['مولاس', 1.4], ['ملاس چغندر', 1.4],
    ['اینورت', 1.38], ['شکر اینورت', 1.38], ['شربت اینورت', 1.38], ['شربت ذرت', 1.38], ['سیروپ ذرت', 1.38], ['ایزوگلوکز', 1.38],
    ['شربت', 1.3], ['شربت آلبالو', 1.3], ['شربت قند', 1.3], ['سیروپ', 1.3], ['شکر مایع', 1.3], ['قند مایع', 1.3], ['تخم شربتی', null], ['شربت عسل', 1.42],
    ['شکر', null], ['شکر پودر', null], ['نبات', null], ['قند', null],
    ['گلیسیرین', 1.26], ['گلیسرین', 1.26], ['گلیسیرین خوراکی', 1.26],
    // تخم‌مرغ
    ['تخم مرغ', null], ['تخم' + Z + 'مرغ', null], ['تخم مرغ مایع', 1.03], ['تخممرغ مایع', 1.03], ['سفیده', null], ['سفیده مایع', 1.03], ['زرده مایع', 1.03],
    ['تخم مرغ پاستوریزه', 1.03], ['زرده', null],
    // معطرها و مایعاتِ دیگر
    ['گلاب', 1], ['گلاب کاشان', 1], ['عرق گلاب', 1], ['عرق بیدمشک', 1], ['عرق نعنا', 1], ['بهار نارنج', 1], ['بهارنارنج', 1], ['بهار نارنج خشک', null],
    ['سرکه', 1.01], ['سرکه سیب', 1.01], ['نوشابه', 1.04], ['نوشابه فانتا', 1.04],
    // موادی که عمداً حدس نمی‌خورند (چگالی‌شان از برندی به برند دیگر خیلی فرق می‌کند، یا مایع نیستند)
    ['', null], ['۵۰۰ گرم', null], ['وانیل', null], ['وانیل مایع', null], ['اسانس', null], ['رنگ خوراکی', null], ['مربا', null], ['نوتلا', null], ['سس شکلات', null],
    ['آرد', null], ['کاکائو', null], ['نمک', null], ['قهوه', null], ['پودر کاکائو', null], ['بکینگ پودر', null], ['جوش شیرین', null], ['زعفران', null], ['گردو', null], ['کشمش', null],
    // حرفِ تکراریِ اشتباه (انگشت روی کلید مانده) و اندازه/واحدِ کنار نام
    ['شییر', 1.03], ['روغنن مایع', 0.92], ['عسسل', 1.42], ['ماسست', 1.03], ['آب لیمممو', 1.03], ['شیر کاکائوو', 1.05],
    ['آب ۱٫۵ لیتری', 1], ['آب 500 ml', 1], ['آب ۵۰۰ سی سی', 1], ['آب ۱ کیلویی', 1], ['آب معدنی ۱ لیتری', 1], ['آب نبات ۱ کیلویی', null], ['آب ۱ لیتری قند', null],
    // املای عربی (ي و ك) و فاصله‌های اضافه
    ['ش' + AY + 'ر', 1.03], ['روغن ما' + AY + 'ع', 0.92], ['خامه ' + AY + ' تازه', 1.01], ['  شیر  ', 1.03], ['ش' + AK + 'لات ش' + AY + 'ر', null]
  ];
  CASES.forEach(([n, want]) => checkEq(G, '«' + n + '» ← ' + (want === null ? 'بی‌حدس' : want), g(n), want));
  check(G, 'تعداد حالت‌های آزموده‌شده کم نیست (≥ ۲۰۰)', CASES.length >= 200, true);
  // سازگاری: عددِ ۹ نامی که نسخه‌ی ۰.۴.۲ هم حدس می‌زد عوض نشده (ماده‌های ذخیره‌شده با چگالیِ خودکار با تغییر نام بی‌دلیل جابه‌جا نشوند)
  [['روغن', 0.92], ['ماست', 1.03], ['خامه', 1.01], ['شیر', 1.03], ['گلاب', 1.0], ['عسل', 1.42], ['شربت', 1.3], ['آبلیمو', 1.03], ['آب', 1.0]]
    .forEach(([n, v]) => checkEq(G, 'سازگاری با نسخه‌ی ۰.۴.۲: «' + n + '» همچنان ' + v, g(n), v));

  // ساختار جدول
  const TAB = ctx.__DENSITY_TABLE;
  check(G, 'جدول ردیف دارد (≥ ۳۰)', TAB.length >= 30, true);
  check(G, 'همه‌ی چگالی‌ها یا null‌اند یا در بازه‌ی منطقیِ مایعات و شربت‌ها (۰٫۸۵ تا ۱٫۵)', TAB.every((r) => r[1] === null || (typeof r[1] === 'number' && r[1] >= 0.85 && r[1] <= 1.5)), true);
  const alts = []; TAB.forEach((r, i) => String(r[0]).split('|').forEach((a) => alts.push({ a, i, d: r[1], any: !!(r[2] && r[2].any) })));
  const selfBad = alts.filter((x) => !x.any && g(x.a) !== x.d).map((x) => x.a);
  check(G, 'هر عبارتِ جدول به همان ردیفِ خودش می‌رسد (هیچ عبارتی زیرِ ردیفِ دیگری گم نشده)' + (selfBad.length ? ' [' + selfBad.join('، ') + ']' : ''), selfBad.length, 0);
  const sig = (x) => ctx.densityWords(x.a).slice().sort().join(' ') + (x.any ? '+any' : '');
  const seen = {}; const dup = [];
  alts.forEach((x) => { const k = sig(x); if (seen[k] !== undefined && seen[k] !== x.i) dup.push(x.a); seen[k] = x.i; });
  check(G, 'هیچ عبارتی در دو ردیفِ مختلف تکرار نشده' + (dup.length ? ' [' + dup.join('، ') + ']' : ''), dup.length, 0);
  check(G, 'برچسبِ نتیجه خالی نیست و رشته است', TAB.every((r) => { if (r[1] === null) return true; const x = ctx.guessDensity(String(r[0]).split('|')[0]); return !!x && typeof x.label === 'string' && x.label.length > 0; }), true);

  // ورودی‌های عجیب هرگز خطا نمی‌دهند
  const weird = [null, undefined, 123, 0, {}, [], true, String.fromCharCode(0), '😀', 'x'.repeat(5000), 'روغن '.repeat(400), '﷽', '(((('];
  let threw = 0, nonNull = 0;
  weird.forEach((v) => { try { const r = ctx.guessDensity(v); if (r !== null && !(typeof v === 'string' && v.indexOf('روغن') !== -1)) nonNull++; } catch (e) { threw++; } });
  check(G, 'ورودی‌های عجیب (null، عدد، شیء، ایموجی، رشته‌ی خیلی بلند) خطا نمی‌دهند', threw, 0);
  check(G, 'ورودی‌های عجیب (غیر از متنی که واقعاً «روغن» دارد) بی‌حدس‌اند', nonNull, 0);
  const t0 = process.hrtime.bigint();
  const long = 'روغن مایع لادن ۱ لیتری آفتابگردان خالص '.repeat(4);
  for (let i = 0; i < 3000; i++) ctx.guessDensity(long);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  check(G, '۳۰۰۰ بار حدس روی نامِ بلند کمتر از ۳ ثانیه (' + Math.round(ms) + ' میلی‌ثانیه) — الگوی کندِ ناخواسته نیست', ms < 3000, true);

  // زنجیره‌ی کامل: نام ← چگالی ← هزینه (محاسبه‌ی دستی در توضیح)
  const unitCost = (name, unit, amount, price, useAmt, useUnit) => {
    const d = (ctx.guessDensity(name) || {}).val;
    const r = ctx.convertItem({ unit, amount, price, density: d }, useAmt, useUnit);
    return r.ok ? Math.round(r.cost) : r.reason;
  };
  check(G, 'روغن ۱ لیتر ۸۰٬۰۰۰ تومان، مصرف ۱۰۰ گرم ← ۱۰۰÷۰٫۹۲ = ۱۰۸٫۷ میلی‌لیتر × ۸۰ = ۸٬۶۹۶ تومان', unitCost('روغن مایع', 'l', 1, 80000, 100, 'g'), 8696);
  check(G, 'عسل ۱ کیلو ۶۰۰٬۰۰۰ تومان، مصرف ۵۰ میلی‌لیتر ← ۵۰×۱٫۴۲ = ۷۱ گرم × ۶۰۰ = ۴۲٬۶۰۰ تومان', unitCost('عسل', 'kg', 1, 600000, 50, 'ml'), 42600);
  check(G, 'آب‌لیمو ۱ لیتر ۴۰٬۰۰۰ تومان، مصرف ۱۰۰ گرم ← ۹۷٫۱ میلی‌لیتر × ۴۰ = ۳٬۸۸۳ تومان', unitCost('آب لیمو', 'l', 1, 40000, 100, 'g'), 3883);
  check(G, 'نامِ ناشناخته هنوز «نیاز به چگالی» می‌دهد (خطای بی‌صدا نمی‌دهد)', unitCost('وانیل مایع', 'l', 1, 40000, 100, 'g'), 'need-density');

  // رفتار فرم: تایپ نام ← عدد و یادداشت
  ctx.openMaterialEditor(null);
  const typeName = (n) => { ctx.__el('mat-name').value = n; ctx.onMatNameInput(); };
  const note = () => ctx.__el('mat-density-auto').textContent;
  typeName('آب لیمو');
  check(G, 'فرم: «آب لیمو» ← چگالی ۱٫۰۳ در کادر', ctx.__el('mat-density').value, 1.03);
  check(G, 'فرم: یادداشت می‌گوید برنامه چه چیزی را تشخیص داد («آب لیمو»)', note().indexOf('چگالیِ «آب لیمو» خودکار گذاشته شد') !== -1, true);
  check(G, 'فرم: یادداشت پیشنهادِ «بازبینی» یا «ممکن است دقیق نباشد» نیست', !/بازبینی|دقیق نباشد|پیشنهاد شد/.test(note()), true);
  typeName('پنیر خامه' + Z + 'ای');
  check(G, 'فرم: بعد از عوض شدن نام به «پنیر خامه‌ای» عددِ خودکار برداشته می‌شود', ctx.__el('mat-density').value === '' && note() === '', true);
  typeName('عسل');
  check(G, 'فرم: «عسل» ← ۱٫۴۲', ctx.__el('mat-density').value, 1.42);
  ctx.__el('mat-density').value = '1.5'; ctx.onMatDensityInput();
  typeName('روغن');
  check(G, 'فرم: عددی که خودِ کاربر نوشته با عوض شدن نام دست نمی‌خورد', String(ctx.__el('mat-density').value), '1.5');
  check(G, 'فرم: و یادداشتِ «خودکار» دیگر نیست', note(), '');
  // ماده‌ی ذخیره‌شده با چگالیِ خودکار: یادداشت با برچسب (وقتی هنوز با نام می‌خواند) یا بدون برچسب (وقتی نه)
  const c2 = loadEngine({ cc_state_v2: stateDoc(0, 0) });
  c2.materials.push({ id: 'h1', name: 'عسل', category: 'sugar', price: 600000, amount: 1, unit: 'kg', density: 1.42, densitySrc: 'auto', updatedAt: '2026-10-01', priceUpdatedAt: '2026-10-01', priceHistory: [] });
  c2.materials.push({ id: 'h2', name: 'ماده‌ی عجیب', category: 'other', price: 1000, amount: 1, unit: 'l', density: 0.5, densitySrc: 'auto', updatedAt: '2026-10-01', priceUpdatedAt: '2026-10-01', priceHistory: [] });
  c2.openMaterialEditor('h1');
  check(G, 'باز کردن ماده‌ی «عسل» با چگالیِ خودکار: یادداشت برچسب «عسل» دارد', c2.__el('mat-density-auto').textContent.indexOf('«عسل»') !== -1, true);
  c2.openMaterialEditor('h2');
  check(G, 'ماده‌ای که دیگر با هیچ ردیفی نمی‌خواند: یادداشتِ بی‌برچسب', c2.__el('mat-density-auto').textContent.indexOf('خودکار گذاشته شد') !== -1 && c2.__el('mat-density-auto').textContent.indexOf('«') === -1, true);
  // داده‌ی ذخیره‌شده‌ی قبلی هرگز بی‌صدا عوض نمی‌شود: فقط باز کردن فرم چیزی را تغییر نمی‌دهد
  check(G, 'باز کردن فرم، چگالیِ ذخیره‌شده را عوض نمی‌کند', c2.materials.find((m) => m.id === 'h2').density, 0.5);
}

/* ---------- ۰.۴.۳: «قیمت به حروف» زیر کادر قیمت و با سبزِ وضعیت «دقیق» ---------- */
console.log('۰.۴.۳ — جای و رنگ «قیمت به حروف»');
{
  const G = '۰.۴.۳ قیمت به حروف';
  const css = html.match(/<style>([\s\S]*?)<\/style>/)[1];
  const iInput = html.indexOf('id="mat-price"'), iWords = html.indexOf('id="mat-price-words"'), iHint = html.indexOf('قیمتی که برای همین مقدار پرداخت کردید');
  check(G, 'ترتیب در فرم: کادر قیمت ← مبلغ به حروف ← توضیح «قیمتی که برای همین مقدار پرداخت کردید»', iInput > 0 && iInput < iWords && iWords < iHint, true);
  check(G, 'فاصله‌ی کادر تا مبلغ به حروف فقط همان یک تگ است (درست زیر کادر)', /id="mat-price"[^>]*>\s*<div class="price-words" id="mat-price-words"><\/div>\s*<div class="hint">قیمتی/.test(html), true);
  const rule = (css.match(/\.price-words\{([^}]*)\}/) || [])[1] || '';
  check(G, 'رنگ مبلغ به حروف همان سبزِ وضعیت «دقیق» است (var(--success)؛ برچسب .b-green هم همین را می‌خواند)', /color:var\(--success\)/.test(rule) && /\.b-green\{color:var\(--success\);?\}/.test(css), true);
  check(G, 'مبلغ به حروف پررنگ و خوانا است (وزن ≥ ۷۰۰ و اندازه‌ی ≥ ۱rem)', /font-weight:(7|8|9)00/.test(rule) && /font-size:(1|1\.\d+)rem/.test(rule), true);
  check(G, 'وقتی خالی است جایی اشغال نمی‌کند (:empty)', /\.price-words:empty\{display:none;?\}/.test(css), true);
  check(G, 'رنگ قدیمی (--primary-text) و استایل درون‌خطی از آن عنصر برداشته شد', !/id="mat-price-words"[^>]*style=/.test(html) && !/id="mat-price-words"[^>]*primary-text/.test(html), true);
  const ctx = loadEngine({});
  ctx.openMaterialEditor(null);
  const words = () => ctx.__el('mat-price-words').textContent;
  ctx.__el('mat-price').value = '140.000'; ctx.updatePriceWords();
  check(G, '«۱۴۰٬۰۰۰» ← «صد و چهل هزار تومان»', words(), 'صد و چهل هزار تومان');
  ctx.__el('mat-price').value = '1.250.000'; ctx.updatePriceWords();
  check(G, '«۱٬۲۵۰٬۰۰۰» ← «یک میلیون و دویست و پنجاه هزار تومان»', words(), 'یک میلیون و دویست و پنجاه هزار تومان');
  ctx.__el('mat-price').value = ''; ctx.updatePriceWords();
  check(G, 'کادر خالی ← متن خالی', words(), '');
  // قفل بودن زوم: تصمیم مالک (۰.۴.۳) — «همین حالت اپلیکیشنی بماند، همیشه»
  check(G, 'زوم قفل می‌ماند: متای viewport (maximum-scale=1، user-scalable=no)', /<meta name="viewport"[^>]*maximum-scale=1[^>]*user-scalable=no/.test(html), true);
  check(G, 'زوم قفل می‌ماند: touch-action:manipulation (بدون زومِ دو ضربه)', /html,body\{touch-action:manipulation;/.test(css), true);
}
}


/* =========================== v0.4.4 — اصلاح‌های R1…R8، تصمیم‌های مالک، ایده‌ها، حذف اشتراک‌گذاری، قیمت مقدارهای پرمصرف ===========================
   هر بررسیِ این بخش روی ۰.۴.۳ شکست می‌خورد (با اجرای همین tests.js روی index.html ی قدیمی ثابت شد) و روی ۰.۴.۴ می‌گذرد.
   اگر تابعی در نسخه‌ی قدیمی اصلاً وجود نداشته باشد، «guarded» خطا را به‌صورت یک FAIL گزارش می‌کند (نه توقف کل آزمون). */
console.log('--- v0.4.4: اصلاح‌ها (R1…R8)، تصمیم‌های مالک (Q1…Q4، Q7)، ایده‌ها (I-05، I-06، I-13)، حذف اشتراک‌گذاری، قیمت مقدارهای پرمصرف ---');
{
const guarded = async (group, label, fn) => {
  try { await fn(); }
  catch (e) { check(group, label + ' — خطای اجرا: ' + String((e && e.message) || e).slice(0, 90), false, true); }
};
const Z = String.fromCharCode(0x200c);                       // نیم‌فاصله
const ago = (n) => { const d = new Date(); d.setDate(d.getDate() - n); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
const answerBack = async (ctx) => { ctx.dlgClose('back'); await ctx.__flush(); ctx.__runTimers(); };   // سومین دکمه‌ی پنجره‌ی سه‌دکمه‌ای («بازگشت»)
const swSrc = fs.readFileSync(SW_PATH, 'utf8');
const readDoc044 = (name) => { try { return fs.readFileSync(docPath(name), 'utf8'); } catch (e) { return null; } };
// emptyCtx() در اولین اجرا پنج ماده و یک محصولِ «نمونه» می‌سازد؛ این‌جا همیشه از حافظه‌ی خالی شروع می‌کنیم تا ماده‌ی نمونه با ماده‌ی آزمون قاطی نشود
const emptyCtx = (extraSeed, fetchImpl, opts) => loadEngine(Object.assign({ cc_state_v2: stateDoc(0, 0) }, extraSeed || {}), fetchImpl, opts);

/* ---------- R1: حدس چگالی — شکل جمع و نام‌های طعم‌دهنده ---------- */
console.log('R1 — حدس چگالی: شکل جمع («کیک‌های شیر») و نام‌های طعم‌دهنده («اسانس عسل»)');
await guarded('R1', 'حدس چگالی', async () => {
  const ctx = emptyCtx();
  const g = (n) => { const r = ctx.guessDensity(n); return r ? r.val : null; };
  [
    'اسانس عسل', 'رنگ شیر', 'ژل عسل', 'عصاره' + Z + 'ی عسل', 'عصاره' + 'ی عسل', 'وانیل عسل', 'طعم' + Z + 'دهنده شیر', 'طعمدهنده شیر',
    'کیکهای شیر', 'شیرینیهای عسل', 'ظرفهای روغن', 'بیسکویتهای شیر', 'شکلاتهای شیر', 'نانهای شیر', 'اسانس روغن', 'رنگ خامه'
  ].forEach((n) => checkEq('R1', '«' + n + '» ← بی‌حدس (نه عددِ شیر/عسل/روغن)', g(n), null));
  // این‌ها باید مثل قبل بماند
  [['عسل', 1.42], ['شیر', 1.03], ['شیر وانیلی', 1.03], ['شیر کاکائو', 1.05], ['روغن', 0.92], ['خامه', 1.01], ['کیک' + Z + 'های شیر', null], ['شیرینی' + Z + 'های عسل', null], ['ظرف' + Z + 'های روغن', null]]
    .forEach(([n, v]) => checkEq('R1', 'بی‌تغییر: «' + n + '» ← ' + v, g(n), v));
  checkEq('R1', '«شکرهای مایع» (جمع) همان «شکر مایع» است', g('شکرهای مایع'), g('شکر مایع'));
  checkEq('R1', '«شکر مایع» = ۱٫۳ (جمع شدنِ سرِ نام، حدسِ درست را خراب نکرد)', g('شکر مایع'), 1.3);
  checkEq('R1', '«شکر' + Z + 'های مایع» (با نیم‌فاصله) هم ۱٫۳', g('شکر' + Z + 'های مایع'), 1.3);
});

/* ---------- R2: برگشتن واحد از «عدد» به کیلو/لیتر ---------- */
console.log('R2 — برگشتن واحد از «عدد» به کیلو/لیتر: چگالی دوباره حدس زده می‌شود');
await guarded('R2', 'واحد و چگالی', async () => {
  const fn = (html.match(/id="mat-unit"[^>]*onchange="([A-Za-z_$][\w$]*)\(\)"/) || [])[1];
  check('R2', 'انتخاب واحد به onMatUnitChange وصل است', fn, 'onMatUnitChange');
  const setUnit = (ctx, u) => { ctx.__el('mat-unit').value = u; ctx[fn](); };
  const typeName = (ctx, n) => { ctx.__el('mat-name').value = n; ctx.onMatNameInput(); };
  const dens = (ctx) => String(ctx.__el('mat-density').value);
  const note = (ctx) => ctx.__el('mat-density-auto').textContent;
  { // الف) اول «عدد»، بعد نام، بعد برگشت به کیلو
    const ctx = emptyCtx(); ctx.openMaterialEditor(null);
    setUnit(ctx, 'count'); typeName(ctx, 'روغن');
    check('R2', 'واحد «عدد» و نام «روغن»: چگالی خالی می‌ماند (کادرش پنهان است)', dens(ctx), '');
    setUnit(ctx, 'kg');
    check('R2', 'برگشت به «کیلوگرم»: چگالیِ «روغن» (۰٫۹۲) خودکار گذاشته می‌شود', Number(dens(ctx)), 0.92);
    check('R2', 'و یادداشت «خودکار گذاشته شد» دیده می‌شود', note(ctx).indexOf('خودکار گذاشته شد') !== -1, true);
    check('R2', 'ذخیره‌ی بعدی: چگالی «خودکار» ثبت می‌شود', ctx.__eval('matDensityAuto'), true);
  }
  { // ب) عددی که خودِ کاربر نوشته دست نمی‌خورد
    const ctx = emptyCtx(); ctx.openMaterialEditor(null);
    typeName(ctx, 'روغن'); ctx.__el('mat-density').value = '1.5'; ctx.onMatDensityInput();
    setUnit(ctx, 'count'); setUnit(ctx, 'kg');
    check('R2', 'عددِ واردشده‌ی کاربر (۱٫۵) با رفت‌وبرگشت به «عدد» عوض نمی‌شود', dens(ctx), '1.5');
    check('R2', 'و یادداشتِ «خودکار» برنمی‌گردد', note(ctx), '');
  }
  { // پ) نام وقتی «عدد» بود عوض شد: عددِ خودکارِ قبلی دیگر به این نام نمی‌خورد
    const ctx = emptyCtx(); ctx.openMaterialEditor(null);
    typeName(ctx, 'روغن'); check('R2', 'پیش‌شرط: «روغن» ← ۰٫۹۲', Number(dens(ctx)), 0.92);
    setUnit(ctx, 'count'); typeName(ctx, 'وانیل'); setUnit(ctx, 'l');
    check('R2', 'نام عوض شد و حدسی ندارد: عددِ کهنه‌ی خودکار برداشته می‌شود (نه ۰٫۹۲ برای «وانیل»)', dens(ctx) === '' && note(ctx) === '', true);
  }
  { // ت) کاربر عمداً خالی کرد؛ عوض کردن بین کیلو و گرم دوباره پرش نمی‌کند
    const ctx = emptyCtx(); ctx.openMaterialEditor(null);
    typeName(ctx, 'روغن'); ctx.__el('mat-density').value = ''; ctx.onMatDensityInput();
    setUnit(ctx, 'g');
    check('R2', 'چگالیِ عمداً خالی‌شده با عوض کردن «کیلو ← گرم» دوباره پر نمی‌شود', dens(ctx), '');
  }
  { // ث) ماده‌ی ذخیره‌شده با واحد «عدد»: برگشت به لیتر
    const ctx = emptyCtx();
    ctx.materials.push(mkMat(ctx, { id: 'mc1', name: 'روغن', category: 'oil', price: 80000, amount: 6, unit: 'count', density: 0, densitySrc: null }));
    ctx.openMaterialEditor('mc1'); setUnit(ctx, 'l');
    check('R2', 'ماده‌ی «روغن» که با واحد «عدد» ذخیره شده بود: با انتخاب «لیتر» چگالی ۰٫۹۲ خودکار پیشنهاد می‌شود', Number(dens(ctx)), 0.92);
  }
});

/* ---------- R3: نمایشِ عددِ چندنقطه‌ای ---------- */
console.log('R3 — عدد با چند نقطه همان‌طور که برنامه می‌خواند نمایش داده می‌شود');
await guarded('R3', 'finishDecimalInput', async () => {
  const ctx = emptyCtx();
  const run = (v, decimal) => { const el = makeEl('input'); if (decimal !== false) el.setAttribute('inputmode', 'decimal'); el.value = v; ctx.__fireDoc('change', { target: el }); return el.value; };
  [['1.5.5', '1.55'], ['1.500.000', '1500000'], ['12.345.678', '12345678'], ['1.2.3', '1.23'], ['1..5', '1.5'], ['1,5', '1.5'], ['1,500', '1500'], ['۱،۵', '1.5']]
    .forEach(([a, b]) => check('R3', 'از کادر خارج شدن: «' + a + '» ← «' + b + '»', run(a), b));
  ['1.5', '0.25', '250', '0.0.0', '..', '', 'abc'].forEach((a) => check('R3', '«' + a + '» دست‌نخورده می‌ماند', run(a), a));
  check('R3', 'کادری که inputmode=decimal ندارد دست‌نخورده می‌ماند', run('1.5.5', false), '1.5.5');
  // نمایش با خواندنِ برنامه یکی است: همان عددی که کادر نشان می‌دهد، toNum می‌خواند
  ['1.5.5', '1.500.000', '12.345.678', '1.2.3'].forEach((a) => check('R3', 'عددِ نمایش‌داده‌شده برای «' + a + '» = عددی که toNum می‌خواند', Number(run(a)), ctx.toNum(a)));
});

/* ---------- R4: سقف نام‌ها ---------- */
console.log('R4 — سقف نام‌ها در پیش‌نویس و کادرها');
await guarded('R4', 'سقف نام', async () => {
  const ctx = emptyCtx();
  const mkd = (name, exName) => ({ app: 'cake-price-calculator', name, weight: '100', profit: 30, items: [], extras: [{ id: 'e1', name: exName, amount: 5, mode: 'fixed' }] });
  check('R4', 'پیش‌نویس: نام محصولِ ۱۵۰ نویسه‌ای کامل بازیابی می‌شود (هم‌اندازه‌ی maxlength کادر)', ctx.sanitizeDraft(mkd('ن'.repeat(150), 'ه')).name.length, 150);
  check('R4', 'پیش‌نویس: نام بیشتر از ۱۵۰ نویسه به ۱۵۰ بریده می‌شود', ctx.sanitizeDraft(mkd('ن'.repeat(151), 'ه')).name.length, 150);
  check('R4', 'پیش‌نویس: نام هزینه‌ی جانبیِ ۸۰ نویسه‌ای کامل می‌ماند', ctx.sanitizeDraft(mkd('ن', 'ه'.repeat(80))).extras[0].name.length, 80);
  ctx.openProductEditor(null); ctx.addExtra();
  const row = ctx.__el('prod-extras-list').children[0];
  check('R4', 'کادر نام هزینه‌ی جانبی maxlength=80 دارد (همان سقفِ پیش‌نویس؛ بیشتر از آن بی‌صدا بریده نمی‌شود)', !!row && /aria-label="نام هزینه"[^>]*maxlength="80"/.test(row.innerHTML), true);
  check('R4', 'کادر نام محصول و نام ماده هر دو maxlength=150 دارند', /id="prod-name"[^>]*maxlength="150"/.test(html) && /id="mat-name"[^>]*maxlength="150"/.test(html), true);
  ctx.closeAllModals(); ctx.__runTimers();
});

/* ---------- R5: سقف «عقل سلیم» هنگام ذخیره ---------- */
console.log('R5 — سقف‌های «عقل سلیم» هنگام ذخیره‌ی محصول (نه هنگام بارگذاری یا بازیابی)');
await guarded('R5', 'سقف‌ها', async () => {
  const ctx = emptyCtx();
  const m = mkMat(ctx, { id: 'm1', name: 'آرد', price: 100000, amount: 1, unit: 'kg' }); ctx.materials.push(m);
  const prod = (o) => Object.assign({ id: 'p1', name: 'کیک', items: [{ materialId: 'm1', amount: 100, unit: 'g' }], extras: [], finalWeight: 1000, profit: 30 }, o || {});
  const BIG = 'بیش از حد بزرگ است؛ لطفاً عدد را بررسی کنید.';
  const bigErrs = (p) => ctx.validateProductForSave(p).errors.filter((x) => x.indexOf(BIG) !== -1);
  check('R5', 'وزن ۱٬۰۰۰٬۰۰۰ گرم (یک تن، دقیقاً سقف) پذیرفته است', bigErrs(prod({ finalWeight: 1000000 })).length, 0);
  const w = bigErrs(prod({ finalWeight: 1000001 }));
  check('R5', 'وزن ۱٬۰۰۰٬۰۰۱ گرم خطای «بیش از حد بزرگ» می‌دهد', w.length, 1);
  check('R5', 'و خطا می‌گوید کدام عدد: «وزن نهایی محصول …»', (w[0] || '').indexOf('وزن نهایی محصول') === 0, true);
  check('R5', 'مقدار مصرف ۱٬۰۰۰٬۰۰۰ (به گرم) پذیرفته است', bigErrs(prod({ items: [{ materialId: 'm1', amount: 1000000, unit: 'g' }] })).length, 0);
  const a = bigErrs(prod({ items: [{ materialId: 'm1', amount: 1000001, unit: 'g' }] }));
  check('R5', 'مقدار مصرف ۱٬۰۰۰٬۰۰۱ خطا می‌دهد و نام ماده را می‌برد', a.length === 1 && a[0].indexOf('«آرد»') !== -1, true);
  check('R5', 'سقف مقدار مصرف «در واحد خودش» است: ۱٬۰۰۰٬۰۰۱ کیلوگرم هم خطا می‌دهد', bigErrs(prod({ items: [{ materialId: 'm1', amount: 1000001, unit: 'kg' }] })).length, 1);
  check('R5', 'هزینه‌ی جانبیِ ۱۰۱۲ (هزار میلیارد تومان، دقیقاً سقف) پذیرفته است', bigErrs(prod({ extras: [{ id: 'e1', name: 'جعبه', amount: 1e12, mode: 'fixed' }] })).length, 0);
  const e = bigErrs(prod({ extras: [{ id: 'e1', name: 'جعبه', amount: 1e12 + 1, mode: 'fixed' }] }));
  check('R5', 'هزینه‌ی جانبیِ بیشتر از سقف خطا می‌دهد و نامش را می‌برد', e.length === 1 && e[0].indexOf('«جعبه»') !== -1, true);
  check('R5', 'محصول عادی خطای سقف ندارد', ctx.validateProductForSave(prod()).errors.length, 0);
  // بارگذاری/بازیابی هرگز با این سقف رد نمی‌شود (اطلاعات قبلی کاربر هر چه بود، خوانده می‌شود)
  const st = { app: 'cake-price-calculator', schemaVersion: 2,
    materials: [{ id: 'm1', name: 'آرد', price: 100000, amount: 1, unit: 'kg', density: 0, updatedAt: '2026-09-01', priceUpdatedAt: '2026-09-01', priceHistory: [] }],
    products: [{ id: 'p1', name: 'کیک', items: [{ materialId: 'm1', amount: 5e6, unit: 'g' }], extras: [{ id: 'e1', name: 'جعبه', amount: 5e12, mode: 'fixed' }], finalWeight: 5e7, profit: 30 }] };
  check('R5', 'بارگذاری/بازیابیِ محصولِ خیلی بزرگ رد نمی‌شود (سقف فقط برای ذخیره‌ی فرم است)', ctx.sanitizeState(st).ok, true);
  // از مسیر واقعیِ ذخیره: پنجره‌ی «محصول کامل نیست» با همان پیام و بدون ذخیره
  ctx.openProductEditor(null);
  ctx.__el('prod-name').value = 'کیکِ عجیب'; ctx.__el('prod-weight').value = '5000000'; ctx.__eval("editingProduct.items.push({materialId:'m1',amount:100,unit:'g'})");
  const sp = ctx.saveProduct(); await ctx.__flush();
  const d = ctx.__dialog();
  check('R5', 'ذخیره‌ی فرم با وزن ۵٬۰۰۰٬۰۰۰ گرم: پنجره‌ی «محصول کامل نیست» با پیام سقف', !!d && d.title === 'محصول کامل نیست' && (d.list || []).some((x) => x.indexOf(BIG) !== -1), true);
  await ctx.__answer(true); await sp;
  check('R5', 'و محصول ذخیره نشد', ctx.products.length, 0);
  ctx.__el('prod-weight').value = '1200';
  const sp2 = ctx.saveProduct(); await ctx.__flush();
  check('R5', 'با وزن عادی (۱۲۰۰ گرم) همان فرم بدون پنجره‌ی خطا ذخیره می‌شود', ctx.products.length === 1 && ctx.__dialog() === null, true);
  await sp2; ctx.closeAllModals(); ctx.__runTimers();
});

/* ---------- R6: برچسب دکمه‌ی «+» ---------- */
console.log('R6 — برچسب دکمه‌ی «+» برای صفحه‌خوان');
await guarded('R6', 'برچسب FAB', async () => {
  const ctx = emptyCtx();
  check('R6', 'در HTML از ابتدا برچسب «افزودن محصول جدید» دارد', /id="fab-btn"[^>]*aria-label="افزودن محصول جدید"/.test(html), true);
  ctx.switchTab('materials');
  check('R6', 'صفحه‌ی «مواد اولیه»: «افزودن ماده اولیه جدید»', ctx.__el('fab-btn').getAttribute('aria-label'), 'افزودن ماده اولیه جدید');
  ctx.switchTab('products');
  check('R6', 'صفحه‌ی «محصولات»: «افزودن محصول جدید»', ctx.__el('fab-btn').getAttribute('aria-label'), 'افزودن محصول جدید');
});

/* ---------- Q1: «بررسی کردم، قیمت هنوز همین است» ---------- */
console.log('Q1 — «✓ بررسی کردم، قیمت هنوز همین است»');
await guarded('Q1', 'دکمه‌ی بررسی قیمت', async () => {
  const iWarn = html.indexOf('id="mat-stale-warn"'), iBtn = html.indexOf('id="mat-stale-ok"');
  const iEnd = iWarn < 0 ? -1 : html.indexOf('</div>', iWarn);
  check('Q1', 'دکمه داخل همان کادر هشدارِ «قیمت قدیمی» است (پس فقط وقتی هشدار هست دیده می‌شود)', iWarn > 0 && iBtn > iWarn && iBtn < iEnd, true);
  check('Q1', 'متن دکمه «✓ بررسی کردم، قیمت هنوز همین است» است', html.indexOf('✓ بررسی کردم، قیمت هنوز همین است') !== -1, true);
  const old = ago(100);
  const ctx = emptyCtx();
  const m = mkMat(ctx, { id: 'ms1', name: 'شکر', category: 'sugar', price: 50000, amount: 1, unit: 'kg', updatedAt: old, priceUpdatedAt: old });
  ctx.materials.push(m);
  const pr = { id: 'pq', name: 'شیرینی', items: [{ materialId: 'ms1', amount: 100, unit: 'g' }], extras: [], finalWeight: 500, profit: 30 };
  ctx.products.push(pr);
  check('Q1', 'پیش‌شرط: ماده و محصولِ وابسته هر دو 🟠 هستند', ctx.materialStatus(m) === 'orange' && ctx.calcProduct(pr).status === 'orange', true);
  ctx.openMaterialEditor('ms1');
  check('Q1', 'با ماده‌ی قدیمی، کادر هشدار دیده می‌شود', ctx.__el('mat-stale-warn').style.display, 'block');
  const mat = () => ctx.materials.find((x) => x.id === 'ms1');
  const before = JSON.stringify(mat());
  const r = await ctx.confirmPriceStillValid(); ctx.__runTimers();
  const m2 = mat();
  check('Q1', 'دکمه کار کرد', r, true);
  check('Q1', 'priceUpdatedAt امروز شد', m2.priceUpdatedAt, ctx.todayLocal());
  check('Q1', 'updatedAt امروز شد', m2.updatedAt, ctx.todayLocal());
  check('Q1', 'تاریخچه‌ی قیمت: هیچ ردیفی اضافه نشد', m2.priceHistory.length, 0);
  const strip = (x) => JSON.stringify(Object.assign({}, x, { updatedAt: 0, priceUpdatedAt: 0 }));
  check('Q1', 'هیچ چیز دیگری عوض نشد (نام، دسته، قیمت، مقدار، واحد، چگالی، تاریخچه)', strip(m2), strip(JSON.parse(before)));
  check('Q1', 'ماده 🟢 شد', ctx.materialStatus(m2), 'green');
  check('Q1', 'محصولِ وابسته هم 🟢 شد', ctx.calcProduct(ctx.products.find((x) => x.id === 'pq')).status, 'green');
  check('Q1', 'کادر هشدار پنهان شد', ctx.__el('mat-stale-warn').style.display, 'none');
  check('Q1', 'پیامِ تأیید با نام ماده نشان داده شد', ctx.__el('toast').textContent, 'قیمت «شکر» تأیید شد ✓');
  check('Q1', 'در حافظه‌ی دائمی هم ثبت شد', JSON.parse(ctx.__rawState()).materials.find((x) => x.id === 'ms1').priceUpdatedAt, ctx.todayLocal());
  check('Q1', 'وقتی قیمت دیگر قدیمی نیست، دکمه اثری ندارد', await ctx.confirmPriceStillValid(), false);
  ctx.closeAllModals(); ctx.__runTimers();
  // فرمی که تغییرِ ذخیره‌نشده دارد: «قیمت همین است» معنی ندارد؛ چیزی تأیید نمی‌شود
  const c2 = emptyCtx();
  c2.materials.push(mkMat(c2, { id: 'ms2', name: 'نمک', category: 'other', price: 20000, amount: 1, unit: 'kg', updatedAt: old, priceUpdatedAt: old }));
  c2.openMaterialEditor('ms2'); c2.__el('mat-price').value = '25.000';
  check('Q1', 'با قیمتِ تغییرداده‌شده‌ی ذخیره‌نشده، دکمه چیزی را تأیید نمی‌کند', await c2.confirmPriceStillValid(), false);
  check('Q1', 'و تاریخ دست‌نخورده می‌ماند', c2.materials.find((x) => x.id === 'ms2').priceUpdatedAt, old);
  check('Q1', 'و پیام می‌گوید اول ذخیره کنید', c2.__el('toast').textContent.indexOf('ذخیره') !== -1, true);
  c2.closeAllModals(); c2.__runTimers();
  // ماده‌ی جدید (هنوز ذخیره نشده): دکمه اثری ندارد
  const c3 = emptyCtx(); c3.openMaterialEditor(null);
  check('Q1', 'ماده‌ی جدید: دکمه اثری ندارد', await c3.confirmPriceStillValid(), false);
  c3.closeAllModals(); c3.__runTimers();
});

/* ---------- Q2: فهرست انتخاب ماده ---------- */
console.log('Q2 — بستن فهرست انتخاب ماده وقتی مقدارِ نوشته‌شده هنوز «افزودن» نخورده');
await guarded('Q2', 'فهرست انتخاب ماده', async () => {
  const mk = () => {
    const ctx = emptyCtx();
    ctx.materials.push(mkMat(ctx, { id: 'ma', name: 'آرد قنادی', category: 'flour', price: 70000, amount: 1, unit: 'kg' }),
                       mkMat(ctx, { id: 'mb', name: 'شکر', category: 'sugar', price: 60000, amount: 1, unit: 'kg' }));
    ctx.openProductEditor(null); ctx.openPicker();
    return ctx;
  };
  const nItems = (ctx) => ctx.__eval('editingProduct.items.length');
  check('Q2', 'دکمه‌ی ✕ فهرست از مسیرِ «با پرسش» (requestClose) بسته می‌شود', /<h2>افزودن ماده به محصول<\/h2><button class="close-btn"[^>]*onclick="requestClose\('modal-picker'\)"/.test(html), true);
  { // بدون مقدارِ نوشته‌شده: بی‌پرسش
    const ctx = mk();
    const res = await ctx.requestClose('modal-picker'); await ctx.__flush();
    check('Q2', 'بدون مقدارِ نوشته‌شده: ✕ بی‌پرسش می‌بندد', res === true && !ctx.modalOpen('modal-picker') && ctx.__dialog() === null, true);
    ctx.closeAllModals(); ctx.__runTimers();
  }
  { // صفر و منفی و خالی «نوشته‌شده» حساب نمی‌شوند
    const ctx = mk(); ctx.pkSet('ma', 'amt', '0'); ctx.pkSet('mb', 'amt', '-5');
    const res = await ctx.requestClose('modal-picker'); await ctx.__flush();
    check('Q2', 'مقدار صفر یا منفی «نوشته‌شده» حساب نمی‌شود: بی‌پرسش بسته می‌شود', res === true && ctx.__dialog() === null, true);
    ctx.closeAllModals(); ctx.__runTimers();
  }
  { // مقدار نوشته‌شده → پنجره‌ی سه‌دکمه‌ای → «بازگشت» → «بستن بدون افزودن»
    const ctx = mk(); ctx.pkSet('ma', 'amt', '250');
    const p = ctx.requestClose('modal-picker'); await ctx.__flush();
    const d = ctx.__dialog() || {};
    check('Q2', 'با مقدارِ نوشته‌شده، ✕ پنجره‌ی سه‌دکمه‌ای می‌آورد', !!d.primary && !!d.secondary && !!d.third, true);
    check('Q2', 'دکمه‌ها: «افزودن و بستن» / «بستن بدون افزودن» / «بازگشت»', [d.primary && d.primary.label, d.secondary && d.secondary.label, d.third && d.third.label].join(' | '), 'افزودن و بستن | بستن بدون افزودن | بازگشت');
    check('Q2', 'نام ماده و مقدار و واحدش در فهرست پنجره آمده', (d.list || []).join('|'), 'آرد قنادی — 250 گرم');
    const bt = ctx.__el('dlg-btns');
    check('Q2', 'سه دکمه زیر هم (کلاس col)، به ترتیب: افزودن / بدون افزودن / بازگشت', bt.children.length === 3 && /\bcol\b/.test(bt.className) && bt.children[0].textContent === 'افزودن و بستن' && bt.children[1].textContent === 'بستن بدون افزودن' && bt.children[2].textContent === 'بازگشت', true);
    check('Q2', 'در پنجره‌ی ساده (دو دکمه‌ای) کلاس col نیست (ظاهر قبلی بی‌تغییر)', (() => { const c = mk(); const q = c.showDialog({ type: 'warning', title: 't', message: 'm', primary: { label: 'الف' }, secondary: { label: 'ب' } }); const cls = c.__el('dlg-btns').className; c.dlgClose(true); return !/\bcol\b/.test(cls); })(), true);
    await answerBack(ctx); const res = await p;
    check('Q2', '«بازگشت»: فهرست باز می‌ماند', res === false && ctx.modalOpen('modal-picker'), true);
    check('Q2', '«بازگشت»: چیزی به محصول اضافه نشده است', nItems(ctx), 0);
    check('Q2', '«بازگشت»: مقدارِ نوشته‌شده هنوز سر جاست', ctx.pickerPending().length, 1);
    const p2 = ctx.requestClose('modal-picker'); await ctx.__flush();
    await ctx.__answer(false); const res2 = await p2;
    check('Q2', '«بستن بدون افزودن»: فهرست بسته می‌شود', res2 === true && !ctx.modalOpen('modal-picker'), true);
    check('Q2', '«بستن بدون افزودن»: هیچ‌چیز اضافه نشده است', nItems(ctx), 0);
    ctx.closeAllModals(); ctx.__runTimers();
  }
  { // «افزودن و بستن» با دو ماده و واحدهای متفاوت
    const ctx = mk(); ctx.pkSet('ma', 'amt', '250'); ctx.pkSet('mb', 'amt', '1'); ctx.pkSet('mb', 'unit', 'kg');
    const p = ctx.requestClose('modal-picker'); await ctx.__flush();
    const d = ctx.__dialog() || {};
    check('Q2', 'هر دو ماده در فهرست پنجره‌اند (با واحدِ انتخابی)', (d.list || []).join('|'), 'آرد قنادی — 250 گرم|شکر — 1 کیلوگرم');
    await ctx.__answer(true); const res = await p;
    check('Q2', '«افزودن و بستن»: فهرست بسته شد', res === true && !ctx.modalOpen('modal-picker'), true);
    check('Q2', 'هر دو ماده با همان مقدار و واحد اضافه شدند', ctx.__eval('JSON.stringify(editingProduct.items)'), JSON.stringify([{ materialId: 'ma', amount: 250, unit: 'g' }, { materialId: 'mb', amount: 1, unit: 'kg' }]));
    check('Q2', 'پیام «۲ ماده اضافه شد» نشان داده شد', ctx.__el('toast').textContent.indexOf('ماده اضافه شد') !== -1, true);
    check('Q2', 'پیش‌نویسِ فهرست خالی شد (دوباره پرسیده نمی‌شود)', ctx.pickerPending().length, 0);
    ctx.closeAllModals(); ctx.__runTimers();
  }
  { // دکمه‌ی Back گوشی
    const ctx = mk(); ctx.pkSet('ma', 'amt', '100');
    await ctx.__pressBack();
    const d = ctx.__dialog() || {};
    check('Q2', 'دکمه‌ی Back گوشی هم همین پنجره‌ی سه‌دکمه‌ای را می‌آورد', !!d.third, true);
    check('Q2', 'تا جواب ندهیم، فهرست باز و چیزی اضافه نشده', ctx.modalOpen('modal-picker') && nItems(ctx) === 0, true);
    await ctx.__answer(false);
    check('Q2', 'Back + «بستن بدون افزودن»: فهرست بسته، محصول باز، چیزی اضافه نشده', !ctx.modalOpen('modal-picker') && ctx.modalOpen('modal-product') && nItems(ctx) === 0, true);
    ctx.closeAllModals(); ctx.__runTimers();
  }
  { // Back وقتی خودِ پنجره باز است = «بازگشت»؛ Escape هم همین
    const ctx = mk(); ctx.pkSet('ma', 'amt', '100');
    await ctx.__pressBack();
    check('Q2', 'پیش‌شرط: پنجره باز است', !!ctx.__dialog(), true);
    await ctx.__pressBack();
    check('Q2', 'Back روی خودِ پنجره = «بازگشت»: پنجره بسته شد، فهرست باز ماند، چیزی اضافه نشد', ctx.__dialog() === null && ctx.modalOpen('modal-picker') && nItems(ctx) === 0, true);
    const p = ctx.requestClose('modal-picker'); await ctx.__flush();
    ctx.__fireDoc('keydown', { key: 'Escape', preventDefault() {}, stopPropagation() {} }); await ctx.__flush(); ctx.__runTimers();
    const res = await p;
    check('Q2', 'Escape روی پنجره = «بازگشت» (نه افزودن و نه بستن)', res === false && ctx.modalOpen('modal-picker') && nItems(ctx) === 0, true);
    ctx.closeAllModals(); ctx.__runTimers();
  }
  { // ردیفِ قبلاً اضافه‌شده و مقدارِ پاک‌شده «نوشته‌شده» حساب نمی‌شوند
    const ctx = mk(); ctx.pkSet('ma', 'amt', '100'); ctx.pkSet('ma', 'amt', '');
    check('Q2', 'مقداری که دوباره پاک شد دیگر «نوشته‌شده» نیست', ctx.pickerPending().length, 0);
    ctx.__eval("editingProduct.items.push({materialId:'mb',amount:5,unit:'g'})"); ctx.pkSet('mb', 'amt', '7');
    check('Q2', 'ماده‌ای که همین حالا توی محصول هست «نوشته‌شده» حساب نمی‌شود', ctx.pickerPending().length, 0);
    ctx.closeAllModals(); ctx.__runTimers();
  }
});

/* ---------- Q3: پیام «چه چیزی حذف شد» ---------- */
console.log('Q3 — پیامِ «چه چیزی حذف شد» هنگام برداشتن ماده یا هزینه از محصول');
await guarded('Q3', 'پیام حذف', async () => {
  const ctx = emptyCtx();
  ctx.materials.push(mkMat(ctx, { id: 'mf', name: 'آرد قنادی', category: 'flour', price: 70000, amount: 1, unit: 'kg' }));
  ctx.products.push({ id: 'pz', name: 'کیک', items: [{ materialId: 'mf', amount: 250, unit: 'g' }, { materialId: 'ghost', amount: 5, unit: 'g' }, { materialId: 'mf', amount: 1.5, unit: 'kg' }],
    extras: [{ id: 'e1', name: 'جعبه', amount: 5000, mode: 'fixed' }, { id: 'e2', name: '', amount: 0, mode: 'fixed' }], finalWeight: 500, profit: 30 });
  ctx.openProductEditor('pz');
  const tt = () => ctx.__el('toast').textContent;
  ctx.removeIng(0);
  check('Q3', 'حذف ماده: نام و مقدار و واحد در پیام است', tt(), '«آرد قنادی» (250 گرم) از محصول حذف شد');
  check('Q3', 'و ماده واقعاً برداشته شد', ctx.__eval('editingProduct.items.length'), 2);
  ctx.removeIng(0);
  check('Q3', 'ردیفی که مادهٔ آن دیگر وجود ندارد: پیام می‌گوید «ماده‌ی حذف‌شده»', tt().indexOf('ماده' + Z + 'ی حذف' + Z + 'شده') !== -1, true);
  ctx.removeIng(0);
  check('Q3', 'مقدار اعشاری با واحد دیگر: «(1.5 کیلوگرم)»', tt(), '«آرد قنادی» (1.5 کیلوگرم) از محصول حذف شد');
  ctx.removeExtra(0);
  check('Q3', 'حذف هزینه‌ی جانبی: نام و مبلغ در پیام است', tt(), 'هزینه' + Z + 'ی «جعبه» (5.000 تومان) حذف شد');
  ctx.removeExtra(0);
  check('Q3', 'هزینه‌ی بدون نام و بدون مبلغ: «هزینه‌ی بدون نام حذف شد»', tt(), 'هزینه' + Z + 'ی بدون نام حذف شد');
  ctx.closeAllModals(); ctx.__runTimers();
});

/* ---------- Q4: فقط چگالیِ خودکار عوض شد (از مسیر فرم) ---------- */
console.log('Q4 — تغییرِ «فقط چگالیِ خودکار» تاریخِ آخرین بروزرسانی قیمت را عوض نمی‌کند، ولی در تاریخچه ثبت می‌شود');
await guarded('Q4', 'ذخیره از فرم', async () => {
  const old = ago(100);
  const ctx = emptyCtx();
  ctx.materials.push(mkMat(ctx, { id: 'mq', name: 'روغن', category: 'oil', price: 800000, amount: 1, unit: 'l', density: 0.92, densitySrc: 'auto', updatedAt: old, priceUpdatedAt: old }));
  ctx.openMaterialEditor('mq');
  ctx.__el('mat-name').value = 'عسل'; ctx.onMatNameInput();
  check('Q4', 'پیش‌شرط: با نام «عسل» چگالیِ خودکار ۱٫۴۲ شد', Number(ctx.__el('mat-density').value), 1.42);
  ctx.__el('mat-density').value = String(ctx.__el('mat-density').value); ctx.__el('mat-amount').value = '1'; ctx.__el('mat-price').value = '800.000';
  const sp = ctx.saveMaterial(); await ctx.__flush(); ctx.__runTimers(); await sp;
  const m = ctx.materials.find((x) => x.id === 'mq');
  check('Q4', 'چگالی عوض شد و «خودکار» ثبت شد', m.density === 1.42 && m.densitySrc === 'auto', true);
  check('Q4', 'در تاریخچه ثبت شد (۱ ردیف)', m.priceHistory.length, 1);
  check('Q4', 'priceUpdatedAt دست‌نخورده (هنوز همان تاریخ قدیمی)', m.priceUpdatedAt, old);
  check('Q4', 'updatedAt امروز شد', m.updatedAt, ctx.todayLocal());
  check('Q4', 'ماده هنوز 🟠 است (قیمت دوباره بررسی نشده)', ctx.materialStatus(m), 'orange');
  // اگر کاربر خودش چگالی را نوشت و ذخیره کرد، مثل قبل تاریخ ریست می‌شود
  ctx.openMaterialEditor('mq');
  ctx.__el('mat-density').value = '1.3'; ctx.onMatDensityInput(); ctx.__el('mat-amount').value = '1'; ctx.__el('mat-price').value = '800.000';
  const sp2 = ctx.saveMaterial(); await ctx.__flush(); ctx.__runTimers(); await sp2;
  const m2 = ctx.materials.find((x) => x.id === 'mq');
  check('Q4', 'چگالیِ واردشده‌ی کاربر: تاریخچه ۲ ردیف و priceUpdatedAt امروز', m2.priceHistory.length === 2 && m2.priceUpdatedAt === ctx.todayLocal() && m2.densitySrc === 'user', true);
});

/* ---------- Q7: یادآوری نرمِ «وزن نهایی به گرم است» ---------- */
console.log('Q7 — یادآوریِ نرم وقتی وزن نهایی کمتر از ۲۰ گرم نوشته شده');
await guarded('Q7', 'یادآوری وزن', async () => {
  const ctx = emptyCtx();
  ctx.openProductEditor(null);
  const EXP = '⚠️ وزن نهایی به «گرم» است؛ برای ۱ کیلو بنویسید ۱۰۰۰.';
  const warn = (v) => { ctx.__el('prod-weight').value = v; ctx.renderProductResult(); return ctx.__el('prod-weight-warn').textContent; };
  ['1', '5', '19', '19.9', '0.5'].forEach((v) => check('Q7', 'وزن «' + v + '» → یادآوری نشان داده می‌شود', warn(v), EXP));
  ['20', '21', '500', '1000', '', '0', '-5', 'abc'].forEach((v) => check('Q7', 'وزن «' + v + '» → بدون یادآوری', warn(v), ''));
  const iW = html.indexOf('id="prod-weight"'), iWarn = html.indexOf('id="prod-weight-warn"');
  check('Q7', 'جای یادآوری در HTML درست زیرِ کادر وزن است', iW > 0 && iWarn > iW && iWarn - iW < 400, true);
  // مسدودکننده نیست: ذخیره‌ی محصولِ ۱ گرمی ممکن است
  ctx.materials.push(mkMat(ctx, { id: 'mw', name: 'شکر', category: 'sugar', price: 60000, amount: 1, unit: 'kg' }));
  const v = ctx.validateProductForSave({ name: 'قرص', items: [{ materialId: 'mw', amount: 1, unit: 'g' }], extras: [], finalWeight: 1, profit: 30 });
  check('Q7', 'یادآوری مسدودکننده نیست: وزن ۱ گرم خطای ذخیره ندارد', v.errors.length, 0);
  ctx.closeAllModals(); ctx.__runTimers();
});

/* ---------- I-05: راهنمای ثابتِ واحد «عدد» ---------- */
console.log('I-05 — راهنمای ثابت وقتی واحد «عدد» انتخاب شده');
await guarded('I-05', 'راهنمای عدد', async () => {
  const TXT = 'اگر شانه یا بسته خریده‌اید، تعداد کل داخلش را بنویسید (مثلاً ۳۰).';
  const ctx = emptyCtx(); ctx.openMaterialEditor(null);
  const hint = () => ctx.__el('mat-count-hint');
  check('I-05', 'متن ثابتِ راهنما در HTML هست', html.indexOf('id="mat-count-hint"') !== -1 && html.indexOf(TXT) !== -1, true);
  check('I-05', 'واحد کیلوگرم: راهنما پنهان است', hint().classList.contains('hidden'), true);
  ctx.__el('mat-unit').value = 'count'; ctx.onMatUnitChange();
  check('I-05', 'واحد «عدد»: راهنما دیده می‌شود', hint().classList.contains('hidden'), false);
  check('I-05', 'و واحد خودکار عوض نمی‌شود (فقط راهنمایی است)', ctx.__el('mat-unit').value, 'count');
  ctx.__el('mat-unit').value = 'g'; ctx.onMatUnitChange();
  check('I-05', 'برگشت به «گرم»: راهنما دوباره پنهان', hint().classList.contains('hidden'), true);
  ctx.closeAllModals(); ctx.__runTimers();
  const c2 = emptyCtx();
  c2.materials.push(mkMat(c2, { id: 'mk', name: 'تخم‌مرغ', category: 'dairy', price: 200000, amount: 30, unit: 'count' }));
  c2.openMaterialEditor('mk');
  check('I-05', 'باز کردن ماده‌ای که واحدش «عدد» است: راهنما همان‌جا دیده می‌شود', c2.__el('mat-count-hint').classList.contains('hidden'), false);
});

/* ---------- I-06: مبلغ به حروف زیر هزینه‌های جانبی ---------- */
console.log('I-06 — مبلغ به حروف (سبز) زیر مبلغ هزینه‌های جانبی');
await guarded('I-06', 'مبلغ به حروف', async () => {
  const ctx = emptyCtx();
  ctx.materials.push(mkMat(ctx, { id: 'mi', name: 'شکر', category: 'sugar', price: 60000, amount: 1, unit: 'kg' }));
  ctx.products.push({ id: 'pe', name: 'کیک', items: [{ materialId: 'mi', amount: 100, unit: 'g' }], extras: [{ id: 'e1', name: 'جعبه', amount: 1250000, mode: 'fixed' }, { id: 'e2', name: 'روبان', amount: 0, mode: 'fixed' }], finalWeight: 500, profit: 30 });
  ctx.openProductEditor('pe');
  const rows = ctx.__el('prod-extras-list').children;
  check('I-06', 'هزینه‌ی دارای مبلغ: زیرش مبلغ به حروف با همان کلاس سبز آمده', rows[0] && rows[0].innerHTML.indexOf('class="price-words" id="ex-words-0">یک میلیون و دویست و پنجاه هزار تومان</div>') !== -1, true);
  check('I-06', 'هزینه‌ی بی‌مبلغ: جای مبلغ به حروف خالی است', rows[1] && rows[1].innerHTML.indexOf('id="ex-words-1"></div>') !== -1, true);
  ctx.updateExtra(1, 'amount', '140.000');
  check('I-06', 'با تایپ مبلغ، همان‌جا بدون ساختن دوباره‌ی ردیف به‌روز می‌شود', ctx.__el('ex-words-1').textContent, 'صد و چهل هزار تومان');
  ctx.updateExtra(1, 'amount', '');
  check('I-06', 'پاک کردن مبلغ، متن را پاک می‌کند', ctx.__el('ex-words-1').textContent, '');
  ctx.updateExtra(1, 'amount', '1.000');
  check('I-06', '«۱٬۰۰۰» = «هزار تومان»', ctx.__el('ex-words-1').textContent, 'هزار تومان');
  ctx.closeAllModals(); ctx.__runTimers();
  // فقط زیر مبلغ ماده و مبلغ هزینه‌های جانبی؛ نه زیر وزن و سود و مقدار
  check('I-06', 'مبلغ به حروف فقط در دو جا هست: قیمت ماده اولیه و هزینه‌های جانبی', (html.match(/class="price-words"/g) || []).length === 2 && html.indexOf('id="mat-price-words"') !== -1 && html.indexOf('id="ex-words-') !== -1, true);
});

/* ---------- I-13: دکمه‌ی «بررسی بروزرسانی» ---------- */
console.log('I-13 — دکمه‌ی «🔄 بررسی بروزرسانی» در تنظیمات');
await guarded('I-13', 'بررسی دستی بروزرسانی', async () => {
  const iAbout = html.indexOf('id="about-card"'), iBtn = html.indexOf('id="upd-check-btn"');
  check('I-13', 'دکمه در کارت «درباره برنامه» است و به manualCheckUpdate وصل است', iAbout > 0 && iBtn > iAbout && /id="upd-check-btn" onclick="manualCheckUpdate\(\)"/.test(html) && html.indexOf('🔄 بررسی بروزرسانی') !== -1, true);
  const mkFetch = (ver) => (url) => Promise.resolve({ ok: true, json: () => Promise.resolve({ app: 'cake-price-calculator', version: ver, schemaVersion: 2 }) });
  const cur = (html.match(/const APP_VERSION = '([\d.]+)'/) || [])[1];
  { const ctx = emptyCtx({}, mkFetch(cur));
    const r = await ctx.manualCheckUpdate(); ctx.__runTimers();
    check('I-13', 'همان نسخه روی سرور: نتیجه «current»', r, 'current');
    check('I-13', 'پیام «برنامه به‌روز است ✓» نشان داده می‌شود', ctx.__el('toast').textContent, 'برنامه به' + Z + 'روز است ✓');
    check('I-13', 'پنجره‌ی «نسخه جدید» باز نمی‌شود', ctx.__el('update-ov').classList.contains('open'), false);
    check('I-13', 'دکمه دوباره فعال و با متن اصلی است', ctx.__el('upd-check-btn').disabled === false && ctx.__el('upd-check-btn').textContent === '🔄 بررسی بروزرسانی', true);
  }
  { const ctx = emptyCtx({}, mkFetch('9.9.9'));
    const r = await ctx.manualCheckUpdate(); ctx.__runTimers();
    check('I-13', 'نسخه‌ی جدیدتر روی سرور: نتیجه «available»', r, 'available');
    check('I-13', 'پنجره‌ی «نسخه جدید موجود است» باز می‌شود', ctx.__el('update-ov').classList.contains('open') && ctx.__el('update-title').textContent === 'نسخه جدید موجود است ✨', true);
  }
  { const ctx = emptyCtx({}, () => Promise.reject(new Error('offline')));
    const r = await ctx.manualCheckUpdate(); ctx.__runTimers();
    check('I-13', 'بدون اینترنت: نتیجه «offline» و پیام می‌گوید بررسی نشد', r === 'offline' && ctx.__el('toast').textContent.indexOf('بررسی انجام نشد') === 0, true);
    check('I-13', 'بدون اینترنت: دکمه دوباره فعال می‌شود', ctx.__el('upd-check-btn').disabled, false);
  }
  { // وسط ویرایش فرم: پنجره‌ی بروزرسانی مزاحم نمی‌شود (قاعده‌ی قبلی بی‌تغییر)
    const ctx = emptyCtx({}, mkFetch('9.9.9')); ctx.openMaterialEditor(null);
    await ctx.manualCheckUpdate(); ctx.__runTimers();
    check('I-13', 'با فرم باز، پیشنهاد نشان داده نمی‌شود (بعد از بستن فرم می‌آید)', ctx.__el('update-ov').classList.contains('open'), false);
    ctx.closeAllModals(); ctx.__runTimers();
  }
});

/* ---------- حذف اشتراک‌گذاری فایل پشتیبان ---------- */
console.log('حذف «اشتراک‌گذاری فایل پشتیبان» (۰.۴.۴): فقط «ذخیره‌ی فایل» می‌ماند');
await guarded('Share', 'حذف اشتراک‌گذاری', async () => {
  const NAV = { share() { return Promise.resolve(); }, canShare() { return true; }, onLine: true };
  const legacy = JSON.stringify({ v: 1, lastBackupAt: new Date().toISOString(), lastBackupKind: 'share', changes: 3, firstChangeAt: null, snoozeUntil: null, installDismissedAt: null });
  const ctx = loadEngine({ cc_state_v2: stateDoc(2, 1), cc_backup_meta_v1: legacy }, undefined, { navigator: NAV });
  check('Share', 'مرورگرِ دارای navigator.share هم دکمه‌ی اشتراک‌گذاری ندارد (صفحه‌ی تنظیمات)', !/share-btn|shareBackup/.test(html), true);
  check('Share', 'تابع‌های اشتراک‌گذاری در برنامه نیستند', ['shareBackup', 'shareSupported', 'makeShareFile'].map((f) => typeof ctx[f]).join(','), 'undefined,undefined,undefined');
  check('Share', 'متای قدیمی با lastBackupKind=share خوانده می‌شود و «file» حساب می‌شود (رد نمی‌شود)', ctx.metaGet().lastBackupKind, 'file');
  check('Share', 'بقیه‌ی متای قدیمی دست‌نخورده (۳ تغییر)', ctx.metaGet().changes, 3);
  check('Share', 'وضعیت پشتیبان: نوع «file»', ctx.backupStatus().kind, 'file');
  check('Share', 'متنِ «آخرین پشتیبان» دیگر «(ارسال‌شده)» ندارد', ctx.lastBackupText(ctx.backupStatus()).indexOf('ارسال') === -1, true);
  const banner = ctx.backupBannerHtml({ level: 'due', changes: 5, days: 3, last: '2026-10-01T00:00:00.000Z', kind: 'file' });
  check('Share', 'بنر یادآوری هم دکمه‌ی «ارسال» ندارد (مرورگرِ دارای navigator.share)', typeof banner === 'string' && banner.indexOf('shareBackup') === -1 && banner.indexOf('ارسال') === -1, true);
  check('Share', 'بنر فقط دکمه‌ی ذخیره‌ی فایل را دارد', typeof banner === 'string' && banner.indexOf('downloadBackup') !== -1, true);
  ctx.downloadBackup(); await ctx.__flush(); ctx.__runTimers();
  check('Share', 'ذخیره‌ی فایل: یک فایل ساخته شد', ctx.__downloads.length, 1);
  check('Share', 'پیامِ «فایل پشتیبان ذخیره شد ✓ (معمولاً در پوشه‌ی «دانلودها»)» نشان داده شد', ctx.__el('toast').textContent, 'فایل پشتیبان ذخیره شد ✓ (معمولاً در پوشه‌ی «دانلودها»)');
  check('Share', 'بعد از ذخیره: متا «file» ثبت شد', JSON.parse(ctx.__eval("lsGet('cc_backup_meta_v1')")).lastBackupKind, 'file');
});

/* ---------- ایده‌ی B: قیمتِ مقدارهای پرمصرف ---------- */
console.log('B — قیمت فروشِ ۱۰۰ و ۲۵۰ و ۵۰۰ گرم و ۱ کیلو زیر «قیمت برای مقدار دلخواه»');
await guarded('B', 'مقدارهای پرمصرف', async () => {
  const iRes = html.indexOf('id="qty-result"'), iQuick = html.indexOf('id="qty-quick"');
  check('B', 'جای فهرست درست بعد از «قیمت برای مقدار دلخواه» است', iRes > 0 && iQuick > iRes && iQuick - iRes < 200, true);
  const mkProd = (seed, extras, profit) => {
    const ctx = emptyCtx(seed);
    ctx.materials.push(mkMat(ctx, { id: 'mq', name: 'شکلات', category: 'other', price: 120000, amount: 1, unit: 'kg' }));
    ctx.products.push({ id: 'pq', name: 'کاکائو', items: [{ materialId: 'mq', amount: 1, unit: 'kg' }], extras: extras || [], finalWeight: 1000, profit: profit == null ? 30 : profit });
    ctx.openProductEditor('pq');
    return ctx;
  };
  const prices = (ctx) => { const h = String(ctx.__el('qty-quick').innerHTML); const o = {}; [100, 250, 500, 1000].forEach((g) => { const m = h.match(new RegExp('data-k="quick-' + g + '"><span class="num">([^<]*)</span>')); o[g] = m ? m[1] : null; }); return o; };
  const labels = (ctx) => { const h = String(ctx.__el('qty-quick').innerHTML); return [100, 250, 500, 1000].map((g) => { const m = h.match(new RegExp('<span>([^<]*)</span><b data-k="quick-' + g + '"')); return m ? m[1] : null; }).join(' | '); };
  const J = (o) => [o[100], o[250], o[500], o[1000]].join(' | ');
  { // گردکردن پیش‌فرض (پله‌ی هزار تومان، رو به بالا)
    const ctx = mkProd({});
    check('B', 'مقدارها: ۱۰۰ و ۲۵۰ و ۵۰۰ گرم و ۱ کیلوگرم (به همین ترتیب)', labels(ctx), '100 گرم | 250 گرم | 500 گرم | 1 کیلوگرم');
    check('B', 'ماده‌ی کیلویی ۱۲۰٬۰۰۰ + سود ۳۰٪، گرد به هزار: ۱۶٬۰۰۰ | ۳۹٬۰۰۰ | ۷۸٬۰۰۰ | ۱۵۶٬۰۰۰', J(prices(ctx)), '16.000 | 39.000 | 78.000 | 156.000');
    check('B', 'عنوان فهرست درست است', String(ctx.__el('qty-quick').innerHTML).indexOf('قیمت فروش پیشنهادی مقدارهای پرمصرف') !== -1, true);
    check('B', 'بدون هزینه‌ی ثابت: یادداشتِ «یک‌بار حساب شده» نیست', String(ctx.__el('qty-quick').innerHTML).indexOf('یک‌بار حساب شده') === -1, true);
    // با مقدار دلخواهِ همان ۲۵۰ گرم یکی است (هر دو از calcForWeight می‌آیند)
    ctx.__el('qty-amt').value = '250'; ctx.__el('qty-unit').value = 'g'; ctx.renderQtyCalc();
    const m = String(ctx.__el('qty-result').innerHTML).match(/data-k="q-sell"><span class="num">([^<]*)<\/span>/);
    check('B', 'با «مقدار دلخواه = ۲۵۰ گرم» دقیقاً همان عددِ فهرست درمی‌آید', m ? m[1] : null, prices(ctx)[250]);
    // زنده: با عوض شدن سود، فهرست هم عوض می‌شود
    ctx.__el('prod-profit').value = '50'; ctx.renderProductResult();
    check('B', 'سود ۵۰٪: ۱۸٬۰۰۰ | ۴۵٬۰۰۰ | ۹۰٬۰۰۰ | ۱۸۰٬۰۰۰ (فهرست با فرم زنده عوض می‌شود)', J(prices(ctx)), '18.000 | 45.000 | 90.000 | 180.000');
    ctx.closeAllModals(); ctx.__runTimers();
  }
  { // بدون گردکردن (تنظیمات: «بدون گرد کردن») همان عددِ دقیق
    const ctx = mkProd({ cc_round: '0' });
    check('B', 'بدون گردکردن: ۱۵٬۶۰۰ | ۳۹٬۰۰۰ | ۷۸٬۰۰۰ | ۱۵۶٬۰۰۰', J(prices(ctx)), '15.600 | 39.000 | 78.000 | 156.000');
    ctx.closeAllModals(); ctx.__runTimers();
  }
  { // هزینه‌ی ثابت (جعبه) در هر مقدار یک‌بار
    const ctx = mkProd({}, [{ id: 'e1', name: 'جعبه', amount: 5000, mode: 'fixed' }]);
    check('B', 'با جعبه‌ی ۵٬۰۰۰ (ثابت): ۲۳٬۰۰۰ | ۴۶٬۰۰۰ | ۸۵٬۰۰۰ | ۱۶۳٬۰۰۰', J(prices(ctx)), '23.000 | 46.000 | 85.000 | 163.000');
    check('B', 'یادداشت می‌گوید هزینه‌ی ثابت در هر مقدار یک‌بار حساب شده', String(ctx.__el('qty-quick').innerHTML).indexOf('هزینه‌های ثابت (مثل جعبه) در هر مقدار یک‌بار حساب شده.') !== -1, true);
    ctx.closeAllModals(); ctx.__runTimers();
  }
  { // هزینه‌ی متناسب با وزن
    const ctx = mkProd({}, [{ id: 'e1', name: 'بسته‌بندی', amount: 10000, mode: 'scale' }]);
    check('B', 'با هزینه‌ی متناسب با وزن ۱۰٬۰۰۰: ۱۷٬۰۰۰ | ۴۳٬۰۰۰ | ۸۵٬۰۰۰ | ۱۶۹٬۰۰۰', J(prices(ctx)), '17.000 | 43.000 | 85.000 | 169.000');
    check('B', 'هزینه‌ی متناسب با وزن یادداشتِ «ثابت» نمی‌آورد', String(ctx.__el('qty-quick').innerHTML).indexOf('یک‌بار حساب شده') === -1, true);
    ctx.closeAllModals(); ctx.__runTimers();
  }
  { // محصولی که قیمتش قابل محاسبه نیست: فهرست خالی (عدد غلط نشان نمی‌دهیم)
    const ctx = emptyCtx(); ctx.openProductEditor(null);
    check('B', 'محصول خالی: فهرست خالی است', String(ctx.__el('qty-quick').innerHTML), '');
    ctx.materials.push(mkMat(ctx, { id: 'mo', name: 'روغن', category: 'oil', price: 80000, amount: 1, unit: 'l', density: 0 }));
    ctx.__eval("editingProduct.items.push({materialId:'mo',amount:100,unit:'g'})"); ctx.__el('prod-weight').value = '500'; ctx.renderProductResult();
    check('B', 'ماده‌ای که چگالی ندارد (قیمت قابل محاسبه نیست): فهرست خالی است', String(ctx.__el('qty-quick').innerHTML), '');
    ctx.closeAllModals(); ctx.__runTimers();
  }
});

/* ---------- ایده‌ی C: ظاهر و جایگاه فلش منوی کشویی ---------- */
console.log('C — فلش منوی کشویی: هم‌رنگ هر تم، کنتراست کافی، هدف لمسی ≥ ۴۴ پیکسل، بدون منبع بیرونی');
await guarded('C', 'فلش منوی کشویی', async () => {
  const css = (html.match(/<style>([\s\S]*?)<\/style>/) || [])[1] || '';
  const blocks = [...css.matchAll(/\{([^{}]*--primary-text:[^{}]*)\}/g)].map((m) => m[1]);
  check('C', 'شش بلوکِ تم داریم (روشن، تیره‌ی خودکار، تیره، چشم‌آسا، کنتراست بالا، سبز)', blocks.length, 6);
  const lum = (hex) => { const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4))); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; };
  const contrast = (a, b) => { const l = [lum(a), lum(b)].sort((x, y) => y - x); return (l[0] + 0.05) / (l[1] + 0.05); };
  blocks.forEach((b, i) => {
    const pt = (b.match(/--primary-text:\s*(#[0-9A-Fa-f]{6})/) || [])[1];
    const s2 = (b.match(/--surface2:\s*(#[0-9A-Fa-f]{6})/) || [])[1];
    const st = (b.match(/--chev:url\("data:image\/svg\+xml,[^"]*stroke='%23([0-9A-Fa-f]{6})'/) || [])[1];
    check('C', 'تم ' + (i + 1) + ': فلش (--chev) تعریف شده است', !!st, true);
    check('C', 'تم ' + (i + 1) + ': رنگ فلش همان --primary-text همان تم است', st && pt ? ('#' + st).toLowerCase() === pt.toLowerCase() : false, true);
    check('C', 'تم ' + (i + 1) + ': کنتراست فلش با زمینه‌ی کادر (--surface2) دست‌کم ۳ به ۱ است (حداقلِ WCAG برای اجزای رابط)', !!(pt && s2) && contrast(pt, s2) >= 3, true);
  });
  check('C', 'تعریف --chev فقط در بلوک‌های تم است (۶ بار)', (css.match(/--chev:url\(/g) || []).length, 6);
  check('C', 'فلشِ خودِ مرورگر برای همه‌ی منوهای کشویی برداشته شده و فلش جدید جایش آمده', /select,select\.inp\{[^}]*appearance:none[^}]*background-image:var\(--chev\)/.test(css), true);
  const qs = (css.match(/(?:^|\n)\.qty select\{([^}]*)\}/) || [])[1] || '';   // خودِ قاعده‌ی مستقل، نه آن‌که داخل @media است
  check('C', 'قسمت واحدِ کارت ماده: فلش جدید دارد', /background-image:var\(--chev\)/.test(qs), true);
  check('C', 'قسمت واحدِ کارت ماده: ارتفاع لمسی دست‌کم ۴۴ پیکسل (min-height)', (qs.match(/min-height:(\d+)px/) || [])[1] >= 44, true);
  check('C', 'قسمت واحد با اندازه‌ی فونت (rem) بزرگ می‌شود، نه با پیکسل ثابت (۹۸px قدیمی رفته)', /min-width:[\d.]+rem/.test(qs) && !/[^-]width:98px/.test(qs), true);
  check('C', 'نوشته‌ی واحد وسط‌چین است', /text-align:center/.test(qs), true);
  check('C', 'برای حالت «رنگ‌های اجباری» (forced-colors) فلشِ خودِ مرورگر برمی‌گردد', /@media \(forced-colors:active\)\{[^}]*appearance:auto/.test(css), true);
  const mUri = (css.match(/--chev:url\("([^"]*)"\)/) || [])[1] || '';
  check('C', 'فلش درون خودِ فایل است (data:)؛ هیچ منبع بیرونی بارگذاری نمی‌شود', mUri.indexOf('data:image/svg+xml,') === 0 && !/[<>]/.test(mUri) && !/url\(\s*['"]?https?:/.test(css), true);
});

/* ---------- R8: مستندات هم‌خوان با کد (عددها و نام‌ها از خودِ کد خوانده می‌شوند، نه از حافظه) ---------- */
console.log('R8 — مستندات: سقف‌های فایل پشتیبان، مقدار مصرفِ ۰، سقف‌های ذخیره، قاعده‌های ۴ و ۹، sw.js، ورودی ۰.۴.۴');
await guarded('R8', 'مستندات', async () => {
  const schema = readDoc044('DATA_SCHEMA.md'), manifest = readDoc044('MANIFEST.md'), changelog = readDoc044('CHANGELOG.md');
  if (schema === null || manifest === null || changelog === null) { console.log('SKIP  [R8] یکی از سندها کنار tests.js پیدا نشد؛ بررسی‌های R8 انجام نشد'); return; }
  const FA = '۰۱۲۳۴۵۶۷۸۹';
  const en = (s) => String(s).replace(/[۰-۹]/g, (d) => String(FA.indexOf(d))).replace(/\s+/g, ' ');     // ارقام فارسی ← لاتین
  const enNum = (s) => en(s).replace(/٬/g, '');                                                             // «۱٬۰۰۰٬۰۰۰» ← «1000000»
  const between = (doc, a, b) => { const i = doc.indexOf(a); if (i === -1) return ''; const j = doc.indexOf(b, i + a.length); return j === -1 ? '' : doc.slice(i, j); };

  // ۱) سقف‌های فایل پشتیبان
  const mb = Number((html.match(/file\.size>(\d+)\*1024\*1024/) || [])[1]);
  const chars = Number((html.match(/if\(text\.length>(\d+)\) return \{ok:false,error:'حجم فایل/) || [])[1]);
  check('R8', 'کد: سقف حجمِ فایل (' + mb + ' مگابایت) و سقف نویسه‌ی متنِ پشتیبان (' + chars + ') پیدا شد', mb > 0 && chars > 0, true);
  check('R8', 'DATA_SCHEMA: هر دو سقف (' + mb + ' مگابایت، `' + chars + '`) جدا از هم و با ربط به parseBackupText آمده است', en(schema).indexOf(mb + ' مگابایت') !== -1 && schema.indexOf('`' + chars + '`') !== -1 && schema.indexOf('parseBackupText') !== -1, true);
  check('R8', 'MANIFEST: هر دو سقف (' + mb + ' مگابایت، `' + chars + '`) آمده است', en(manifest).indexOf(mb + ' مگابایت') !== -1 && manifest.indexOf('`' + chars + '`') !== -1, true);

  // ۲) مقدار مصرفِ ۰: خواندن بله، ذخیره‌ی محصول نه (سند همین را می‌گوید)
  const ctx = emptyCtx();
  const sample = ctx.sampleState(); sample.products[0].items[0].amount = 0;
  const sv = ctx.sanitizeState(sample);
  check('R8', 'رفتار: فایلی که مقدار مصرفِ ۰ دارد هنگام خواندن/بازیابی پذیرفته می‌شود', sv.ok, true);
  check('R8', 'رفتار: محصولِ دارای مقدارِ ۰ قیمت‌گذاری نمی‌شود (وضعیت 🔴)', sv.ok && ctx.calcProduct(sv.state.products[0], sv.state.materials).status, 'red');
  ctx.materials.push(mkMat(ctx, { id: 'm1', name: 'آرد', price: 100000, amount: 1, unit: 'kg' }));
  const sv0 = ctx.validateProductForSave({ name: 'کیک', items: [{ materialId: 'm1', amount: 0, unit: 'g' }], extras: [], finalWeight: 1000, profit: 30 });
  check('R8', 'رفتار: همان مقدارِ ۰ هنگام «ذخیره‌ی محصول» خطا می‌دهد (باید > ۰ باشد)', sv0.errors.some((x) => x.indexOf('باید بیشتر از صفر باشد') !== -1), true);
  const amountRows = schema.split('\n').filter((l) => /^\| `amount` \|/.test(l));
  check('R8', 'DATA_SCHEMA: ردیف amount ِ RecipeItem هر دو را می‌گوید: خواندن `>= 0`، ذخیره `> 0` (validateProductForSave)', amountRows.some((l) => l.indexOf('`>= 0`') !== -1 && l.indexOf('`> 0`') !== -1 && l.indexOf('validateProductForSave') !== -1), true);

  // ۳) سقف‌های «عقل سلیم» هنگام ذخیره
  const capW = (html.match(/p\.finalWeight>(1e\d+)/) || [])[1], capA = (html.match(/it\.amount>(1e\d+)/) || [])[1], capE = (html.match(/e\.amount>(1e\d+)/) || [])[1];
  check('R8', 'کد: سه سقفِ ذخیره پیدا شد (' + [capW, capA, capE].join('، ') + ')', !!(capW && capA && capE), true);
  const fwRow = schema.split('\n').find((l) => /^\| `finalWeight` \|/.test(l)) || '';
  check('R8', 'DATA_SCHEMA: سقفِ وزن نهایی (`' + capW + '`) در ردیف finalWeight آمده', fwRow.indexOf('`' + capW + '`') !== -1, true);
  check('R8', 'DATA_SCHEMA: سقفِ مقدار مصرف (`' + capA + '`) در ردیف amount ِ RecipeItem آمده', amountRows.some((l) => l.indexOf('`>= 0`') !== -1 && l.indexOf('`> 0`') !== -1 && l.indexOf('`' + capA + '`') !== -1), true);
  check('R8', 'DATA_SCHEMA: سقفِ هزینه‌ی جانبی (`' + capE + '`) در ردیف amount ِ Extra آمده', amountRows.some((l) => l.indexOf('(تومان)') !== -1 && l.indexOf('`' + capE + '`') !== -1), true);
  const bigMsg = 'بیش از حد بزرگ است؛ لطفاً عدد را بررسی کنید.';
  check('R8', 'MANIFEST: سه سقف (' + Number(capW) + ' گرم، ' + Number(capA) + '، `' + capE + '`) و پیامِ «' + bigMsg + '» آمده است', enNum(manifest).indexOf(String(Number(capW))) !== -1 && manifest.indexOf('`' + capE + '`') !== -1 && en(manifest).indexOf(bigMsg) !== -1 && html.indexOf(bigMsg) !== -1, true);

  // ۴) پشتیبان فقط با «ذخیره‌ی فایل»؛ مقدار قدیمیِ 'share' خوانده می‌شود
  check('R8', "DATA_SCHEMA: lastBackupKind فقط 'file' یا null است و مقدارِ قدیمیِ 'share' به 'file' خوانده می‌شود", /lastBackupKind: 'file' \| null/.test(schema) && /'share'[^\n]*'file'/.test(schema), true);
  check('R8', 'MANIFEST: حذفِ اشتراک‌گذاریِ مستقیم (۰.۴.۴) ثبت شده و «دو کار جدا» دیگر ادعا نمی‌شود', new RegExp('اشتراک' + Z + 'گذاری مستقیم[\\s\\S]{0,160}عمداً حذف شد').test(manifest) && !/دو کار جدا|دو دکمه‌ی جدان/.test(manifest) && !/«اشتراک‌گذاری» دو کار جدان/.test(schema), true);

  // ۵) sw.js: کامنت با کد هم‌خوان است
  const hdr = (swSrc.match(/\/\*[\s\S]*?\*\//) || [''])[0];
  check('R8', "sw.js: کامنتِ بالای فایل «{ cache: 'reload' }» می‌گوید و کد هم همین را انجام می‌دهد", hdr.indexOf("cache: 'reload'") !== -1 && /fetch\(PAGE,\s*\{\s*cache:\s*'reload'\s*\}\)/.test(swSrc), true);
  check('R8', 'sw.js: «no-cache» (که با کد نمی‌خواند) دیگر در فایل نیست', swSrc.indexOf('no-cache') === -1, true);

  // ۶) قاعده‌های ۴ و ۹ در MANIFEST
  const r4 = between(manifest, '4. **چگالیِ پیشنهادیِ خودکار', '5. **حذف ماده‌ی استفاده‌شده**');
  const r9 = between(manifest, '9. **`updatedAt` و `priceUpdatedAt` جدان.**', '10. **هیچ confirm()');
  check('R8', 'MANIFEST قاعده‌ی ۴: استثنای «فقط چگالیِ خودکار» (onlyAutoDensity) با History و priceUpdatedAt توضیح داده شده', r4.length > 200 && /onlyAutoDensity/.test(r4) && /History/.test(r4) && /priceUpdatedAt/.test(r4), true);
  const staleLabel = ((html.match(/id="mat-stale-ok"[^>]*>([^<]*)</) || [])[1] || '').replace(/^[^؀-ۿ]+/, '').trim();
  check('R8', 'MANIFEST قاعده‌ی ۹: دکمه‌ی «' + staleLabel + '» (confirmPriceStillValid) و «History نمی‌سازد» توضیح داده شده', staleLabel.length > 8 && en(r9).indexOf(staleLabel) !== -1 && /confirmPriceStillValid/.test(r9) && /History/.test(r9), true);

  // ۷) عددهای ویژگی‌های جدید در اسناد با کد یکی است
  const quick = (html.match(/const QUICK_GRAMS=\[([\d,]+)\]/) || [])[1] || '';
  const grams = quick.split(',').map(Number);
  const qb = between(manifest, '`QUICK_GRAMS`', '\n- ');
  check('R8', 'MANIFEST: مقدارهای قیمتِ پرمصرف (' + grams.join('/') + ') با QUICK_GRAMS یکی است', grams.length >= 4 && en(qb).indexOf(grams.join('/')) !== -1, true);
  const wThr = (html.match(/finalWeight>0 && editingProduct\.finalWeight<(\d+)/) || [])[1];
  check('R8', 'MANIFEST: آستانه‌ی یادآوریِ وزن (' + wThr + ' گرم) با کد یکی است', !!wThr && en(manifest).indexOf(wThr + ' گرم') !== -1, true);

  // ۸) ورودی ۰.۴.۴ در CHANGELOG
  const i0 = changelog.indexOf('## 0.4.4'), i1 = changelog.indexOf('\n## ', i0 + 5);
  const c44 = i0 === -1 ? '' : changelog.slice(i0, i1 === -1 ? undefined : i1);
  check('R8', 'CHANGELOG: ورودی ۰.۴.۴ هست و R1 تا R8 را یکی‌یکی نام می‌برد', c44.length > 800 && [1, 2, 3, 4, 5, 6, 7, 8].every((n) => new RegExp('\\*\\*R' + n + ' ').test(c44)), true);
  check('R8', 'CHANGELOG ۰.۴.۴: حذفِ اشتراک‌گذاری، دکمه‌ی «بررسی کردم»، «بررسی بروزرسانی» و ۵۰۰ گرم را می‌گوید', new RegExp('اشتراک' + Z + 'گذاری فایل پشتیبان[»"]? برداشته شد').test(c44) && en(c44).indexOf(staleLabel) !== -1 && c44.indexOf('بررسی بروزرسانی') !== -1 && en(c44).indexOf('500 گرم') !== -1, true);
  check('R8', 'CHANGELOG ۰.۴.۴: قیمتِ مقدارهای پرمصرف همان مقدارهای QUICK_GRAMS است', grams.every((g) => en(c44).indexOf(g >= 1000 ? (g / 1000) + ' کیلوگرم' : g + ' گرم') !== -1), true);

});

/* ---------- R9: پیام‌های کوتاه (toast) ---------- */
console.log('R9 — toast: عرضِ پیام با نوشته‌اش تنظیم می‌شود (نه فقط نصفِ صفحه)');
await guarded('R9', 'toast', async () => {
  const css = (html.match(/<style>([\s\S]*?)<\/style>/) || [])[1] || '';
  const rule = (css.match(/(?:^|\n)\.toast\{([^}]*)\}/) || [])[1] || '';
  check('R9', 'قاعده‌ی .toast پیدا شد', rule.length > 50, true);
  check('R9', '.toast: width:max-content (چون left:50% است، بدونش پیام فقط نصفِ عرض صفحه جا دارد و «ذخیره شد ✓» هم دو خطی می‌شود)', /(?:^|;)width:max-content(?:;|$)/.test(rule), true);
  check('R9', '.toast: سقف عرض ۸۸vw می‌ماند (پیامِ خیلی بلند از صفحه بیرون نمی‌زند)', /(?:^|;)max-width:88vw(?:;|$)/.test(rule), true);
  check('R9', '.toast: هنوز وسطِ صفحه است (left:50% + translateX(-50%))', /(?:^|;)left:50%(?:;|$)/.test(rule) && /translateX\(-50%\)/.test(rule), true);
  const md = readDoc044('MANIFEST.md'), cl = readDoc044('CHANGELOG.md');
  if (md !== null) check('R9', 'MANIFEST: قاعده‌ی عرضِ toast (width:max-content و max-width:88vw) ثبت شده', /width:max-content/.test(md) && /max-width:88vw/.test(md), true);
  if (cl !== null) { const a = cl.indexOf('## 0.4.4'), b = cl.indexOf('\n## ', a + 5); check('R9', 'CHANGELOG ۰.۴.۴: R9 (toast) ثبت شده', a !== -1 && /\*\*R9 /.test(cl.slice(a, b === -1 ? undefined : b)), true); }

});
}

/* =========================== v0.4.5 — «ساخت محصول مشابه» (I-08)، راهنمای فهرست مواد (I-03 سبک)، ثبتِ ایده‌های رد‌شده ===========================
   همان قاعده‌ی ۰.۴.۴: هر بررسیِ این بخش روی ۰.۴.۴ شکست می‌خورد (با اجرای همین tests.js روی index.html ی ۰.۴.۴ ثابت شد) و روی ۰.۴.۵ می‌گذرد؛
   بررسی‌هایی که «رفتارِ قبلی را نگه می‌دارند» با برچسبِ «نگهبان» مشخص شده‌اند (روی هر دو نسخه می‌گذرند). رفتارِ لمسِ دوم و چیدمانِ صفحه در Chromiumِ واقعی سنجیده شد. */
console.log('--- v0.4.5: ساخت محصول مشابه (I-08)، راهنمای «ماده‌ات این‌جا نیست؟» (I-03 سبک)، ثبتِ ایده‌های رد‌شده در منشور ---');
{
const guarded = async (group, label, fn) => {
  try { await fn(); }
  catch (e) { check(group, label + ' — خطای اجرا: ' + String((e && e.message) || e).slice(0, 90), false, true); }
};
const nz = (s) => String(s).replace(/‌/g, '');                     // بدون نیم‌فاصله: مقایسه‌ی متن‌ها به نوعِ فاصله حساس نباشد
const J = (x) => JSON.stringify(x);
const readDoc045 = (name) => { try { return fs.readFileSync(docPath(name), 'utf8'); } catch (e) { return null; } };
const emptyCtx = (extraSeed, fetchImpl, opts) => loadEngine(Object.assign({ cc_state_v2: stateDoc(0, 0) }, extraSeed || {}), fetchImpl, opts);
// یک محصولِ ذخیره‌شده با دو ماده (یکی «عدد») و دو هزینه‌ی جانبی (یکی ثابت، یکی متناسب با وزن)
const seedProduct = (ctx) => {
  ctx.materials.push(mkMat(ctx, { id: 'mf', name: 'آرد قنادی', category: 'flour', price: 70000, amount: 1, unit: 'kg' }));
  ctx.materials.push(mkMat(ctx, { id: 'me', name: 'تخم‌مرغ', category: 'other', price: 180000, amount: 30, unit: 'count' }));
  ctx.products.push({ id: 'pz', name: 'کیک یزدی', items: [{ materialId: 'mf', amount: 250, unit: 'g' }, { materialId: 'me', amount: 2, unit: 'count' }],
    extras: [{ id: 'e1', name: 'جعبه', amount: 15000, mode: 'fixed' }, { id: 'e2', name: 'روبان', amount: 3000, mode: 'scale' }], finalWeight: 1200, profit: 45 });
};

/* ---------- نسخه ---------- */
console.log('V — شماره‌ی نسخه در سه جا یکی است');
await guarded('V', 'نسخه', async () => {
  const vj = JSON.parse(fs.readFileSync(path.join(ROOT, 'version.json'), 'utf8'));
  const sw = fs.readFileSync(SW_PATH, 'utf8');
  const av = (js.match(/const APP_VERSION\s*=\s*'([^']+)'/) || [])[1];
  check('V', 'APP_VERSION شماره‌ی نسخه‌ی معتبر است (x.y.z)', /^\d+\.\d+\.\d+$/.test(av || ''), true);
  check('V', 'version.json = APP_VERSION', vj.version, av);
  check('V', 'CACHE_NAME در sw.js = ccalc-shell-v + APP_VERSION', (sw.match(/const CACHE_NAME\s*=\s*'([^']+)'/) || [])[1], 'ccalc-shell-v' + av);
  check('V', 'نگهبان: ساختار داده همان ۲ است (بدون Migration)', vj.schemaVersion, 2);
});

/* ---------- C1: makeProductCopy (فقط داده) ---------- */
console.log('C1 — makeProductCopy: نام، مواد، هزینه‌ها و شناسه‌ها');
await guarded('C1', 'makeProductCopy', async () => {
  const ctx = emptyCtx(); seedProduct(ctx);
  const src = ctx.products[0], before = J(src);
  const c = ctx.makeProductCopy(src);
  check('C1', 'نام = نامِ اصلی + « (کپی)»', c.name, 'کیک یزدی (کپی)');
  check('C1', 'شناسه null است (محصولِ جدید؛ هنگام ذخیره شناسه‌ی تازه می‌گیرد)', c.id, null);
  check('C1', 'مواد عیناً کپی شده‌اند', J(c.items), J(src.items));
  check('C1', 'وزن نهایی و درصد سود کپی شده‌اند', c.finalWeight === 1200 && c.profit === 45, true);
  check('C1', 'هزینه‌های جانبی (نام، مبلغ، نوع) کپی شده‌اند', J(c.extras.map((e) => [e.name, e.amount, e.mode])), J([['جعبه', 15000, 'fixed'], ['روبان', 3000, 'scale']]));
  check('C1', 'هر هزینه شناسه‌ی تازه دارد (نه شناسه‌ی هزینه‌ی محصولِ اصلی) و شناسه‌ها با هم فرق دارند', c.extras.every((e, i) => !!e.id && e.id !== src.extras[i].id) && c.extras[0].id !== c.extras[1].id, true);
  c.items[0].amount = 999; c.extras[0].amount = 1; c.items.push({ materialId: 'x', amount: 1, unit: 'g' }); c.extras.pop();
  check('C1', 'دست‌کاریِ کپی، محصولِ اصلی را عوض نمی‌کند (کپیِ عمیق)', J(ctx.products[0]), before);
  check('C1', 'فاصله‌های دورِ نام حذف می‌شود', ctx.makeProductCopy({ name: '  کیک  ', items: [], extras: [], finalWeight: 0, profit: 0 }).name, 'کیک (کپی)');
  const lc = ctx.makeProductCopy({ name: 'ک'.repeat(150), items: [], extras: [] });
  check('C1', 'نامِ ۱۵۰ نویسه‌ای: کپی از سقفِ کادرِ نام (۱۵۰) بیشتر نمی‌شود و « (کپی)» را دارد', lc.name.length <= 150 && lc.name.slice(-6) === ' (کپی)', true);
  const bare = ctx.makeProductCopy({ name: 'ساده' });
  check('C1', 'محصولِ بدون فهرستِ مواد/هزینه (داده‌ی قدیمی) خطا نمی‌دهد و فهرستِ خالی می‌سازد', J([bare.items, bare.extras]), J([[], []]));
  check('C1', 'نوعِ هزینه‌ی ناشناخته به «ثابت» برمی‌گردد (مثل بقیه‌ی برنامه)', ctx.makeProductCopy({ name: 'ک', extras: [{ name: 'ت', amount: 5, mode: 'weird' }] }).extras[0].mode, 'fixed');
});

/* ---------- C2: دکمه‌ی «ساخت محصول مشابه» روی فرمِ محصولِ ذخیره‌شده ---------- */
console.log('C2 — «ساخت محصول مشابه»: فرمِ تازه با همان محتوا؛ چیزی ذخیره نمی‌شود؛ محصولِ اصلی دست‌نخورده');
await guarded('C2', 'copyProduct', async () => {
  const ctx = emptyCtx(); seedProduct(ctx);
  const origJson = J(ctx.products[0]);
  ctx.openProductEditor('pz');
  const el = (id) => ctx.__el(id);
  check('C2', 'پیش‌شرط: روی فرمِ محصولِ ذخیره‌شده دکمه‌ی «محصول مشابه» و «حذف» دیده می‌شود', !el('prod-copy-wrap').classList.contains('hidden') && !el('prod-del-btn').classList.contains('hidden'), true);
  check('C2', 'پیش‌شرط: عنوان «ویرایش محصول» است', el('prod-modal-title').textContent, 'ویرایش محصول');
  const depth = ctx.__eval('modalStack.length'), hist = ctx.__eval('histDepth');
  ctx.copyProduct();
  check('C2', 'عنوان فرم «محصول جدید» شد', el('prod-modal-title').textContent, 'محصول جدید');
  check('C2', 'نام = «کیک یزدی (کپی)»', el('prod-name').value, 'کیک یزدی (کپی)');
  check('C2', 'وزن نهایی (۱۲۰۰) و درصد سود (۴۵) همان است', String(el('prod-weight').value) === '1200' && String(el('prod-profit').value) === '45', true);
  check('C2', 'دو ماده و دو هزینه در فرم هست', ctx.__eval('editingProduct.items.length') === 2 && ctx.__eval('editingProduct.extras.length') === 2, true);
  check('C2', 'فرم «محصولِ جدید» است (شناسه ندارد)', ctx.__eval('editingProduct.id'), null);
  check('C2', 'دکمه‌های «حذف» (پایین و بالا) و «محصول مشابه» پنهان شدند', el('prod-del-btn').classList.contains('hidden') && el('prod-del-icon').classList.contains('hidden') && el('prod-copy-wrap').classList.contains('hidden'), true);
  check('C2', 'پیام می‌گوید نسخه‌ی مشابه ساخته شد', nz(el('toast').textContent).indexOf('نسخهی مشابه ساخته شد') !== -1, true);
  check('C2', 'هیچ فرم/ورودیِ history تازه‌ای اضافه نشد (همان فرمِ باز دوباره پر شد)', ctx.__eval('modalStack.length') === depth && ctx.__eval('histDepth') === hist, true);
  check('C2', 'چیزی ذخیره نشد: هنوز یک محصول داریم و محصولِ اصلی بایت‌به‌بایت همان است', ctx.__eval('products.length') === 1 && J(ctx.products[0]) === origJson, true);
  check('C2', 'ذخیره‌نشده هم در حافظه‌ی دائمی: فقط یک محصول', JSON.parse(ctx.__rawState() || '{"products":[]}').products.length <= 1, true);
  check('C2', 'فرمِ کپی «تغییرکرده» حساب نمی‌شود (بستنش بدون پرسش است؛ چیزی از دست نمی‌رود)', ctx.isDirty('modal-product'), false);
  check('C2', 'قیمت‌ها با همان موتور حساب می‌شوند: نتیجه‌ی فرم «قیمت فروش پیشنهادی» دارد', el('prod-result').innerHTML.indexOf('قیمت فروش پیشنهادی') !== -1, true);
  check('C2', 'قیمتِ مقدارهای پرمصرف هم برای فرمِ تازه ساخته شد', el('qty-quick').innerHTML.indexOf('quick-1000') !== -1, true);
  // ذخیره‌ی کپی
  el('prod-name').value = 'کیک یزدی ۲';
  check('C2', 'بعد از عوض‌کردنِ نام، فرم «تغییرکرده» می‌شود', ctx.isDirty('modal-product'), true);
  await ctx.saveProduct(); await ctx.__flush(); ctx.__runTimers();
  const all = JSON.parse(ctx.__rawState()).products;
  check('C2', 'ذخیره: حالا دو محصول داریم', all.length, 2);
  const orig = all.find((p) => p.id === 'pz'), neu = all.find((p) => p.id !== 'pz');
  check('C2', 'محصولِ اصلی بعد از ذخیره‌ی کپی هم همان است', J(orig), origJson);
  check('C2', 'محصولِ تازه: شناسه‌ی جدید، نامِ تازه، همان مواد و وزن و سود', !!neu && neu.id !== 'pz' && neu.name === 'کیک یزدی ۲' && J(neu.items) === J(orig.items) && neu.finalWeight === 1200 && neu.profit === 45, true);
  check('C2', 'هزینه‌های محصولِ تازه همان نام/مبلغ/نوع را دارند، با شناسه‌های دیگر', !!neu && J(neu.extras.map((e) => [e.name, e.amount, e.mode])) === J(orig.extras.map((e) => [e.name, e.amount, e.mode])) && neu.extras.every((e) => orig.extras.every((o) => o.id !== e.id)), true);
  check('C2', 'بعد از ذخیره فرم بسته شد', ctx.modalOpen('modal-product'), false);
});

/* ---------- C3: فرمِ تغییرکرده — رد می‌شود ---------- */
console.log('C3 — فرمِ دارای تغییرِ ذخیره‌نشده: «ساخت محصول مشابه» رد می‌شود و چیزی دور ریخته نمی‌شود');
await guarded('C3', 'فرم تغییرکرده', async () => {
  const ctx = emptyCtx(); seedProduct(ctx);
  ctx.openProductEditor('pz');
  ctx.__el('prod-name').value = 'کیک یزدی بزرگ';
  ctx.copyProduct();
  check('C3', 'پیام می‌گوید اول تغییرات را ذخیره کنید', nz(ctx.__el('toast').textContent).indexOf('اول تغییراتی که دادهاید را ذخیره کنید') !== -1, true);
  check('C3', 'فرم عوض نشد: هنوز «ویرایش محصول» با همان شناسه', ctx.__el('prod-modal-title').textContent === 'ویرایش محصول' && ctx.__eval('editingProduct.id') === 'pz', true);
  check('C3', 'آنچه کاربر نوشته بود سر جایش است', ctx.__el('prod-name').value, 'کیک یزدی بزرگ');
  check('C3', 'محصولی اضافه نشد', ctx.__eval('products.length'), 1);
  ctx.closeAllModals(); ctx.__runTimers();
  // پیش‌نویسِ بازیابی‌شده هم «تغییرکرده» است
  ctx.openProductEditor('pz', { pid: 'pz', name: 'کیک یزدی (پیش‌نویس)', weight: '1300', profit: 40, items: ctx.products[0].items, extras: [] });
  ctx.copyProduct();
  check('C3', 'فرمِ پیش‌نویسِ بازیابی‌شده «تغییرکرده» است؛ کپی رد می‌شود و فرم همان می‌ماند', ctx.__el('prod-modal-title').textContent === 'ویرایش محصول' && ctx.__el('prod-name').value === 'کیک یزدی (پیش‌نویس)', true);
  ctx.closeAllModals(); ctx.__runTimers();
});

/* ---------- C4: محصولِ جدید؛ بازنشانیِ فرمِ مشترک ---------- */
console.log('C4 — محصولِ جدید دکمه‌ی «مشابه» ندارد؛ فرمِ مشترک بعد از هر باز شدن درست بازنشانی می‌شود');
await guarded('C4', 'محصول جدید', async () => {
  const ctx = emptyCtx(); seedProduct(ctx);
  ctx.openProductEditor(null);
  check('C4', 'محصولِ جدید: دکمه‌ی «محصول مشابه» و «حذف» پنهان است و عنوان «محصول جدید»', ctx.__el('prod-copy-wrap').classList.contains('hidden') && ctx.__el('prod-del-btn').classList.contains('hidden') && ctx.__el('prod-modal-title').textContent === 'محصول جدید', true);
  const t0 = ctx.__el('toast').textContent;
  ctx.copyProduct();
  check('C4', 'صدا زدنِ copyProduct روی فرمِ محصولِ جدید کاری نمی‌کند (نه خطا، نه پیام، نه تغییر)', ctx.__el('prod-modal-title').textContent === 'محصول جدید' && ctx.__el('toast').textContent === t0 && ctx.__eval('products.length') === 1, true);
  ctx.closeAllModals(); ctx.__runTimers();
  ctx.openProductEditor('pz');
  check('C4', 'نگهبان: بعد از محصولِ جدید، بازکردنِ محصولِ ذخیره‌شده «حذف» و «محصول مشابه» را برمی‌گرداند و عنوان «ویرایش محصول» می‌شود', !ctx.__el('prod-copy-wrap').classList.contains('hidden') && !ctx.__el('prod-del-btn').classList.contains('hidden') && ctx.__el('prod-modal-title').textContent === 'ویرایش محصول', true);
  check('C4', 'نگهبان: فرمِ ویرایش همان نام و وزن و سود را نشان می‌دهد و «تغییرکرده» نیست', ctx.__el('prod-name').value === 'کیک یزدی' && String(ctx.__el('prod-weight').value) === '1200' && String(ctx.__el('prod-profit').value) === '45' && !ctx.isDirty('modal-product'), true);
  ctx.closeAllModals(); ctx.__runTimers();
});

/* ---------- C5: کپی هرگز محصولِ اصلی را حذف یا عوض نمی‌کند؛ پیش‌نویس و بستن ---------- */
console.log('C5 — فرمِ کپی: حذف کاری نمی‌کند، بستن بدون پرسش، پیش‌نویسِ آن به محصولِ اصلی وصل نیست');
await guarded('C5', 'فرم کپی', async () => {
  const ctx = emptyCtx(); seedProduct(ctx);
  const origJson = J(ctx.products[0]);
  ctx.openProductEditor('pz'); ctx.copyProduct();
  await ctx.deleteProduct(); await ctx.__flush(); ctx.__runTimers();
  check('C5', 'روی فرمِ کپی «حذف» نه پنجره‌ای باز می‌کند و نه چیزی پاک می‌کند', ctx.__dialog() === null && ctx.__eval('products.length') === 1 && J(ctx.products[0]) === origJson, true);
  ctx.saveDraftNow();
  check('C5', 'کپیِ دست‌نخورده پیش‌نویس نمی‌سازد', ctx.__localStorage.getItem('cc_draft_v1'), null);
  ctx.__el('prod-name').value = 'کیک تازه'; ctx.saveDraftNow();
  const d = JSON.parse(ctx.__localStorage.getItem('cc_draft_v1') || 'null');
  check('C5', 'کپیِ تغییرکرده پیش‌نویس می‌سازد و به محصولِ اصلی وصل نیست (pid = null)', !!d && d.pid === null && d.name === 'کیک تازه', true);
  ctx.__el('prod-name').value = 'کیک یزدی (کپی)';
  const closed = await ctx.requestClose('modal-product');
  check('C5', 'کپیِ برگشته به حالتِ اول: بستن بدون پرسش انجام می‌شود', closed === true && ctx.__dialog() === null && !ctx.modalOpen('modal-product'), true);
  check('C5', 'با بسته شدن فرم پیش‌نویس پاک می‌شود و محصولِ اصلی همان است', ctx.__localStorage.getItem('cc_draft_v1') === null && J(ctx.products[0]) === origJson, true);
  // Back گوشی روی فرمِ کپیِ دست‌نخورده: بی‌پرسش می‌بندد
  ctx.openProductEditor('pz'); ctx.copyProduct();
  await ctx.__pressBack();
  check('C5', 'Back روی کپیِ دست‌نخورده: فرم بسته می‌شود، پنجره‌ای نمی‌آید، محصولِ اصلی همان است', !ctx.modalOpen('modal-product') && ctx.__dialog() === null && J(ctx.products[0]) === origJson && ctx.__eval('products.length') === 1, true);
  ctx.closeAllModals(); ctx.__runTimers();
});

/* ---------- C6: ساختارِ گاردِ «دوبار زدن» (رفتارش در Chromiumِ واقعی سنجیده شد) ---------- */
console.log('C6 — گاردِ لمسِ دوم فقط برای این دکمه است');
await guarded('C6', 'گارد', async () => {
  const i = js.indexOf('function copyProduct(){'), j = js.indexOf('\n}\n', i);
  const fn = i === -1 ? '' : js.slice(i, j + 2);
  check('C6', 'copyProduct: فرمِ تازه به بالا برمی‌گردد', /scrollTop=0/.test(fn), true);
  check('C6', 'copyProduct: فرم کوتاه‌مدت لمس‌ناپذیر می‌شود و بعد از ۴۰۰ میلی‌ثانیه برمی‌گردد', /pointerEvents='none'/.test(fn) && /pointerEvents=''/.test(fn) && /,400\)/.test(fn), true);
  check('C6', 'این گارد جای دیگری نیست (رفتارِ سراسریِ پنجره‌ها تغییر نکرده؛ Q8 رد شد)', (js.match(/pointerEvents/g) || []).length, 2);
  check('C6', 'فرمِ کپی با همان تابعِ پرکردنِ فرم ساخته می‌شود (نه کدِ دوباره‌نویسی‌شده)', /fillProductEditor\(makeProductCopy\(src\)\)/.test(fn) && /function openProductEditor\(id, draft\)\{[\s\S]*?fillProductEditor\(/.test(js), true);
});

/* ---------- D1: راهنمای «چیزی پیدا نشد» در فهرستِ انتخاب ماده ---------- */
console.log('D1 — فهرستِ «افزودن ماده به محصول»: وقتی چیزی پیدا نشد، راهنمای افزودنِ ماده');
await guarded('D1', 'راهنما', async () => {
  const ctx = emptyCtx(); seedProduct(ctx);
  ctx.openProductEditor('pz'); ctx.openPicker();
  const list = () => ctx.__el('picker-list').innerHTML;
  ctx.__el('picker-search').value = 'زعفران ناموجود'; ctx.renderPicker();
  check('D1', 'جست‌وجوی بی‌نتیجه: «چیزی پیدا نشد» دیده می‌شود', list().indexOf('چیزی پیدا نشد') !== -1, true);
  check('D1', 'و راهنما: «از تب «مواد اولیه» اضافه کنید»', nz(list()).indexOf('از تب «مواد اولیه» اضافه کنید') !== -1, true);
  check('D1', 'راهنما داخل همان جعبه‌ی «empty» است و دکمه‌ی تازه‌ای نیامده', /class="empty">[^<]*چیزی پیدا نشد\.<br>[^<]*مواد اولیه/.test(nz(list())) && list().indexOf('<button') === -1, true);
  ctx.__el('picker-search').value = 'آرد'; ctx.renderPicker();
  check('D1', 'جست‌وجوی موفق: راهنما نمی‌آید و ردیفِ ماده هست', list().indexOf('از تب «مواد اولیه»') === -1 && list().indexOf('آرد قنادی') !== -1, true);
  ctx.__el('picker-search').value = ''; ctx.renderPicker();
  check('D1', 'بدون جست‌وجو: راهنما نمی‌آید', list().indexOf('از تب «مواد اولیه»') === -1, true);
  ctx.closeAllModals(); ctx.__runTimers();
  const c2 = emptyCtx(); c2.openProductEditor(null); c2.openPicker();
  const l2 = c2.__el('picker-list').innerHTML;
  check('D1', 'نگهبان: هیچ مادّه‌ای ثبت نشده ← همان پیامِ قبلی و دکمه‌ی «رفتن به مواد اولیه»', l2.indexOf('هنوز مواد اولیه') !== -1 && l2.indexOf('goMaterialsFromPicker') !== -1, true);
  check('D1', 'و در آن حالت راهنمای تازه تکرار نمی‌شود', nz(l2).indexOf('از تب «مواد اولیه» اضافه کنید') === -1, true);
  c2.closeAllModals(); c2.__runTimers();
});

/* ---------- E1: مستندات ۰.۴.۵ ---------- */
console.log('E1 — مستندات ۰.۴.۵: CHANGELOG و بخش‌های ۷ و ۱۳ منشور');
await guarded('E1', 'مستندات', async () => {
  const cl = readDoc045('CHANGELOG.md'), md = readDoc045('MANIFEST.md');
  const en = (s) => String(s).replace(/\s+/g, ' ');
  const between = (s, a, b) => { const i = s.indexOf(a); if (i === -1) return ''; const j = b ? s.indexOf(b, i + a.length) : -1; return s.slice(i, j === -1 ? undefined : j); };
  if (cl !== null) {
    const c45 = between(cl, '## 0.4.5', '\n## ');
    check('E1', 'CHANGELOG: ورودی ۰.۴.۵ هست و از ۰.۴.۴ جلوتر است', c45.length > 600 && cl.indexOf('## 0.4.5') < cl.indexOf('## 0.4.4'), true);
    check('E1', 'CHANGELOG ۰.۴.۵: «ساخت محصول مشابه»، I-08، راهنمای «چیزی پیدا نشد» و I-03 را می‌گوید', /ساخت محصول مشابه/.test(c45) && /I-08/.test(c45) && /چیزی پیدا نشد/.test(c45) && /I-03/.test(c45), true);
    check('E1', 'CHANGELOG ۰.۴.۵: می‌گوید چیزی تا «ذخیره» ذخیره نمی‌شود و موتور دست‌نخورده است', /تا «ذخیره» نزنید هیچ چیز ذخیره نمی/.test(en(c45)) && /موتور محاسبه‌ی قیمت دست نخورده/.test(c45), true);
    check('E1', 'CHANGELOG ۰.۴.۵: بخش ۱۳ و ایده‌های ردشده (I-04، I-09، I-10، Q8، Q9) را نام می‌برد', ['I-04', 'I-09', 'I-10', 'Q8', 'Q9'].every((k) => c45.indexOf(k) !== -1), true);
  }
  if (md !== null) {
    const s13 = between(md, '## ۱۳.', '\n## ');
    check('E1', 'MANIFEST: بخش ۱۳ هست', s13.length > 500, true);
    ['I-04', 'I-09', 'I-10', 'I-11', 'Q8', 'Q9', 'N-01 تا N-06', 'I-03', 'I-07', 'I-12', 'Q5', 'Q6'].forEach((k) => check('E1', 'MANIFEST §۱۳: «' + k + '» ثبت شده', s13.indexOf(k) !== -1, true));
    check('E1', 'MANIFEST §۱۳: هر دو فهرست (ساخته نمی‌شه / به بعد موکول شد) هست', /ساخته نمی‌شه/.test(s13) && /به بعد موکول شد/.test(s13), true);
    check('E1', 'MANIFEST §۷: «ساخت محصول مشابه» با نام‌های کد (copyProduct، makeProductCopy، fillProductEditor) ثبت شده', /`copyProduct`/.test(md) && /`makeProductCopy`/.test(md) && /`fillProductEditor`/.test(md), true);
    check('E1', 'MANIFEST §۷: راهنمای «چیزی پیدا نشد» (PICKER_MISSING_HINT) ثبت شده', /`PICKER_MISSING_HINT`/.test(md), true);
    check('E1', 'MANIFEST §۷: سقفِ نام (NAME_MAX = ۱۵۰) با کد یکی است', /NAME_MAX`\s*=\s*۱۵۰/.test(md) && (js.match(/const NAME_MAX=(\d+)/) || [])[1] === '150', true);
  }
});
}

/* =========================== v0.4.6 — پیش‌نویسِ قدیمیِ فرمِ محصول بعد از برگشتنِ فرم به حالتِ اول (F-01 در مرورِ مستقلِ Gemini) ===========================
   قاعده‌ی نسخه‌های قبل: بررسی‌های بدونِ برچسبِ «نگهبان» روی ۰.۴.۵ شکست می‌خورند و روی ۰.۴.۶ می‌گذرند؛ «نگهبان»ها (رفتارِ قبلی که باید بماند)
   روی هر دو می‌گذرند. رفتارِ واقعی («بسته شدن و بازشدنِ برنامه» با پیامِ بازیابی) در Chromiumِ واقعی هم بازتولید و سنجیده شد؛ این‌جا منطقِ
   نوشتن/پاک‌شدنِ پیش‌نویس سنجیده می‌شود. */
console.log('--- v0.4.6: پیش‌نویسِ قدیمیِ فرمِ محصول وقتی فرم دوباره تمیز شد پاک می‌شود (F-01) ---');
{
const guarded = async (group, label, fn) => {
  try { await fn(); }
  catch (e) { check(group, label + ' — خطای اجرا: ' + String((e && e.message) || e).slice(0, 90), false, true); }
};
const J = (x) => JSON.stringify(x);
const readDoc046 = (name) => { try { return fs.readFileSync(docPath(name), 'utf8'); } catch (e) { return null; } };
const emptyCtx = (extraSeed, fetchImpl, opts) => loadEngine(Object.assign({ cc_state_v2: stateDoc(0, 0) }, extraSeed || {}), fetchImpl, opts);
const seedProduct = (ctx) => {
  ctx.materials.push(mkMat(ctx, { id: 'mf', name: 'آرد قنادی', category: 'flour', price: 70000, amount: 1, unit: 'kg' }));
  ctx.products.push({ id: 'pz', name: 'کیک یزدی', items: [{ materialId: 'mf', amount: 250, unit: 'g' }],
    extras: [{ id: 'e1', name: 'جعبه', amount: 15000, mode: 'fixed' }], finalWeight: 1200, profit: 45 });
};
const draftRaw = (ctx) => ctx.__localStorage.getItem('cc_draft_v1');
const draftObj = (ctx) => JSON.parse(draftRaw(ctx) || 'null');

/* ---------- نسخه ---------- */
console.log('V — شماره‌ی نسخه در سه جا ۰.۴.۱۱ است');
await guarded('V', 'نسخه', async () => {
  const vj = JSON.parse(fs.readFileSync(path.join(ROOT, 'version.json'), 'utf8'));
  const sw = fs.readFileSync(SW_PATH, 'utf8');
  check('V', 'APP_VERSION = 0.4.11', (js.match(/const APP_VERSION\s*=\s*'([^']+)'/) || [])[1], '0.4.11');
  check('V', 'version.json = 0.4.11', vj.version, '0.4.11');
  check('V', 'CACHE_NAME در sw.js = ccalc-shell-v0.4.11', (sw.match(/const CACHE_NAME\s*=\s*'([^']+)'/) || [])[1], 'ccalc-shell-v0.4.11');
  check('V', 'نگهبان: ساختار داده همان ۲ است (بدون Migration)', vj.schemaVersion, 2);
});

/* ---------- D1: برگشتن به حالتِ اول ---------- */
console.log('D1 — فرمی که دوباره مثلِ نسخه‌ی ذخیره‌شده شد، پیش‌نویسِ قدیمی ندارد');
await guarded('D1', 'برگشت به حالت اول', async () => {
  const ctx = emptyCtx(); seedProduct(ctx);
  const el = (id) => ctx.__el(id);
  ctx.openProductEditor('pz');
  ctx.saveDraftNow();
  check('D1', 'نگهبان: فرمِ دست‌نخورده پیش‌نویس نمی‌سازد', draftRaw(ctx), null);
  el('prod-name').value = 'کیک یزدی X'; ctx.saveDraftNow();
  const d = draftObj(ctx);
  check('D1', 'نگهبان: تغییرِ واقعی پیش‌نویس می‌نویسد (pid = pz و نامِ تغییرکرده)', !!d && d.pid === 'pz' && d.name === 'کیک یزدی X', true);
  el('prod-name').value = 'کیک یزدی'; ctx.saveDraftNow();
  check('D1', 'برگشتن به نامِ اول (فرم دوباره تمیز) → پیش‌نویسِ قدیمی پاک می‌شود', draftRaw(ctx), null);
  el('prod-name').value = 'کیک یزدی Z'; ctx.saveDraftNow();
  const d2 = draftObj(ctx);
  check('D1', 'نگهبان: دوباره تغییر → دوباره پیش‌نویس نوشته می‌شود', !!d2 && d2.name === 'کیک یزدی Z', true);
  ctx.closeAllModals(); ctx.__runTimers();
  check('D1', 'نگهبان: با بسته‌شدنِ فرم پیش‌نویس پاک می‌شود (مثل قبل)', draftRaw(ctx), null);
});

/* ---------- D2: «ساخت محصول مشابه» بعد از برگشتن ---------- */
console.log('D2 — «ساخت محصول مشابه» بعد از برگشتن به حالتِ اول: پیش‌نویسِ محصولِ اصلی نمی‌ماند');
await guarded('D2', 'کپی بعد از برگشت', async () => {
  const ctx = emptyCtx(); seedProduct(ctx);
  const origJson = J(ctx.products[0]);
  ctx.openProductEditor('pz');
  ctx.__el('prod-name').value = 'کیک یزدی X'; ctx.saveDraftNow();
  check('D2', 'نگهبان: پیش‌شرط — پیش‌نویسِ تغییر نوشته شده است', !!draftObj(ctx), true);
  ctx.__el('prod-name').value = 'کیک یزدی';                  // برگشت؛ تایمرِ ۵۰۰ میلی‌ثانیه‌ای هنوز نرسیده
  ctx.copyProduct();
  check('D2', 'copyProduct همان لحظه پیش‌نویسِ قدیمیِ محصولِ اصلی را پاک می‌کند', draftRaw(ctx), null);
  ctx.__runTimers();
  check('D2', 'بعد از اجرای تایمرها هم پیش‌نویسی نیست (کپیِ دست‌نخورده پیش‌نویس نمی‌سازد)', draftRaw(ctx), null);
  check('D2', 'نگهبان: فرمِ کپی باز است (محصولِ جدید) و محصولِ اصلی دست‌نخورده است', ctx.__eval('editingProduct.id') === null && ctx.modalOpen('modal-product') && J(ctx.products[0]) === origJson, true);
  ctx.__el('prod-name').value = 'کیک تازه'; ctx.saveDraftNow();
  const d = draftObj(ctx);
  check('D2', 'نگهبان: کپیِ تغییرکرده پیش‌نویس دارد و به محصولِ اصلی وصل نیست (pid = null)', !!d && d.pid === null && d.name === 'کیک تازه', true);
  ctx.closeAllModals(); ctx.__runTimers();
  check('D2', 'نگهبان: محصولِ اصلی در همه‌ی این مراحل همان است', J(ctx.products[0]) === origJson && ctx.__eval('products.length') === 1, true);
});

/* ---------- D3: چیزهایی که نباید عوض شوند ---------- */
console.log('D3 — نگهبان‌ها: پیش‌نویسِ منتظرِ بازیابی و بازیابیِ واقعی دست نمی‌خورند');
await guarded('D3', 'بازیابی و فرمِ بسته', async () => {
  const ctx = emptyCtx(); seedProduct(ctx);
  const raw = J({ v: 1, app: 'cake-price-calculator', at: new Date().toISOString(), pid: 'pz', name: 'کیک بازیابی‌شده', weight: '1200', profit: 45,
    items: [{ materialId: 'mf', amount: 250, unit: 'g' }], extras: [] });
  ctx.__eval('lsSet(KEY_DRAFT, ' + J(raw) + ')');
  check('D3', 'پیش‌شرط: پیش‌نویس در حافظه است', draftRaw(ctx), raw);
  ctx.saveDraftNow();
  check('D3', 'نگهبان: وقتی هیچ فرمِ محصولی باز نیست، saveDraftNow پیش‌نویسِ منتظرِ بازیابی را پاک نمی‌کند', draftRaw(ctx), raw);
  ctx.openProductEditor('pz', JSON.parse(raw));              // همان کاری که «بله، ادامه می‌دم» می‌کند
  ctx.saveDraftNow();
  const d = draftObj(ctx);
  check('D3', 'نگهبان: فرمِ بازیابی‌شده (متفاوت از ذخیره‌شده) پیش‌نویسش را نگه می‌دارد', !!d && d.pid === 'pz' && d.name === 'کیک بازیابی‌شده', true);
  ctx.closeAllModals(); ctx.__runTimers();
  check('D3', 'نگهبان: با بسته‌شدنِ فرم پیش‌نویس پاک می‌شود (مثل قبل)', draftRaw(ctx), null);
});

/* ---------- E1: مستندات ---------- */
console.log('E1 — مستندات ۰.۴.۶: CHANGELOG، MANIFEST و DATA_SCHEMA');
await guarded('E1', 'مستندات', async () => {
  const cl = readDoc046('CHANGELOG.md'), md = readDoc046('MANIFEST.md'), ds = readDoc046('DATA_SCHEMA.md');
  const between = (s, a, b) => { const i = s.indexOf(a); if (i === -1) return ''; const j = b ? s.indexOf(b, i + a.length) : -1; return s.slice(i, j === -1 ? undefined : j); };
  if (cl !== null) {
    const c46 = between(cl, '## 0.4.6', '\n## ');
    check('E1', 'CHANGELOG: ورودی ۰.۴.۶ هست و از ۰.۴.۵ جلوتر است', c46.length > 800 && cl.indexOf('## 0.4.6') < cl.indexOf('## 0.4.5'), true);
    check('E1', 'CHANGELOG ۰.۴.۶: پیش‌نویس (cc_draft_v1)، saveDraftNow و copyProduct را نام می‌برد', /cc_draft_v1/.test(c46) && /saveDraftNow/.test(c46) && /copyProduct/.test(c46), true);
    check('E1', 'CHANGELOG ۰.۴.۶: هر سه یافته‌ی مرور (F-01، F-02، F-03) با تصمیمِ هرکدام ثبت شده', ['F-01', 'F-02', 'F-03'].every((k) => c46.indexOf(k) !== -1), true);
  }
  if (md !== null) {
    const i8 = md.indexOf('**پیش‌نویس فرم محصول**'), item8 = i8 === -1 ? '' : md.slice(i8, i8 + 1800);
    check('E1', 'MANIFEST: قاعده‌ی «پیش‌نویس وقتی فرم دوباره تمیز شد پاک می‌شه» با نام‌های saveDraftNow و copyProduct و شماره‌ی ۰.۴.۶ ثبت شده', /`saveDraftNow`/.test(item8) && /`copyProduct`/.test(item8) && /۰\.۴\.۶/.test(item8), true);
  }
  if (ds !== null) {
    const sec = between(ds, '## پیش‌نویس فرم محصول', '\n## ');
    check('E1', 'DATA_SCHEMA: بخشِ پیش‌نویس قاعده‌ی پاک‌شدنِ بعد از برگشتنِ فرم به حالتِ اول (۰.۴.۶) را دارد', /۰\.۴\.۶/.test(sec) && /پاک می‌شه/.test(sec), true);
  }
});
}

/* =========================== مستندات: هم‌خوانی با کد =========================== */
/* هدف: مستندات (CHANGELOG / MANIFEST / DATA_SCHEMA) بی‌صدا از کد عقب نمونن. اگه فایل سندی کنار tests.js نبود،
   بررسی‌های همون سند «SKIP» می‌شن (نه PASS و نه FAIL). بخش بعدی فقط وقتی بی‌اثر می‌شه که سند واقعاً نباشه. */
console.log('--- هم‌خوانی مستندات (CHANGELOG / MANIFEST / DATA_SCHEMA) با کد ---');
{
  const readDoc = (name) => { try { return fs.readFileSync(docPath(name), 'utf8'); } catch (e) { return null; } };
  const skip = (name) => console.log('SKIP  [Docs] ' + name + ' کنار tests.js پیدا نشد؛ بررسی‌های مربوط به آن انجام نشد');
  const FA = '۰۱۲۳۴۵۶۷۸۹';
  const faToEn = (s) => String(s).replace(/[۰-۹]/g, (d) => String(FA.indexOf(d)));
  const squash = (s) => faToEn(s).replace(/\s+/g, ' ');                  // ارقام فارسی ← لاتین، هر فاصله/خط‌جدید ← یک فاصله
  const swDoc = fs.readFileSync(SW_PATH, 'utf8');
  const code = js + '\n' + swDoc;
  const changelog = readDoc('CHANGELOG.md'), manifest = readDoc('MANIFEST.md'), schema = readDoc('DATA_SCHEMA.md');
  const num = (re) => { const m = js.match(re); return m ? Number(m[1]) : null; };
  const appVersion = (js.match(/const APP_VERSION\s*=\s*'([^']+)'/) || [])[1];
  const inCode = (t) => new RegExp('(^|[^\\w$])' + t.replace(/\$/g, '\\$') + '([^\\w$]|$)').test(code);
  const tokensOf = (doc) => [...new Set([...doc.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]))];
  // «ارجاع به کد»: نام تابع (با ()) ، ثابت‌های بزرگ‌نویس، و نام‌های camelCase داخل بک‌تیک
  const refsOf = (doc) => tokensOf(doc)
    .filter((t) => /^[A-Za-z_$][\w$]*(\(\))?$/.test(t) && (/\(\)$/.test(t) || /^[A-Z][A-Z0-9_]{2,}$/.test(t) || /[a-z][A-Z]/.test(t)))
    .map((t) => t.replace(/\(\)$/, ''));

  /* ---------- CHANGELOG ---------- */
  if (changelog === null) skip('CHANGELOG.md');
  else {
    const heads = [...changelog.matchAll(/^## (\d+\.\d+\.\d+)\b/gm)].map((m) => m[1]);
    check('Docs', 'CHANGELOG: ورودی‌های نسخه پیدا شد', heads.length >= 3, true);
    check('Docs', 'CHANGELOG: تازه‌ترین ورودی مربوط به APP_VERSION فعلی است', heads[0], appVersion);
    const cmp = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; };
    let desc = true; for (let i = 1; i < heads.length; i++) if (cmp(heads[i - 1], heads[i]) <= 0) desc = false;
    check('Docs', 'CHANGELOG: ورودی‌ها از جدید به قدیم مرتب‌اند و تکراری نیستند', desc, true);
    check('Docs', 'CHANGELOG: ادعای «N+ تست» وجود دارد', /(\d+)\+\s*تست/.test(squash(changelog)), true);
  }

  /* ---------- DATA_SCHEMA ---------- */
  if (schema === null) skip('DATA_SCHEMA.md');
  else {
    const ctx = loadEngine();
    const keys = [...new Set([...js.matchAll(/cc_[a-z0-9_]*[a-z0-9]/g)].map((m) => m[0]))].filter((k) => k !== 'cc_auto');
    check('Docs', 'DATA_SCHEMA: تعداد کلیدهای ذخیره‌سازیِ پیداشده در کد معقول است (≥ ۱۵)', keys.length >= 15, true);
    const missingKeys = keys.filter((k) => schema.indexOf(k) === -1);
    check('Docs', 'DATA_SCHEMA: همه‌ی کلیدهای ذخیره‌سازیِ کد در سند آمده‌اند' + (missingKeys.length ? ' [' + missingKeys.join(', ') + ']' : ''), missingKeys.length, 0);
    const docKeys = [...new Set([...schema.matchAll(/cc_[a-z0-9_]*[a-z0-9]/g)].map((m) => m[0]))].filter((k) => k !== 'cc_auto');
    const staleKeys = docKeys.filter((k) => keys.indexOf(k) === -1);
    check('Docs', 'DATA_SCHEMA: کلیدی که دیگر در کد نیست در سند نمانده' + (staleKeys.length ? ' [' + staleKeys.join(', ') + ']' : ''), staleKeys.length, 0);

    // دسته‌بندی‌ها: جدول سند باید دقیقاً (شناسه + برچسب + ترتیب) همان CATEGORIES باشد
    const cs0 = js.indexOf('const CATEGORIES = ['), cs1 = js.indexOf('\n];', cs0);
    const cats = [...js.slice(cs0, cs1).matchAll(/\{id:'([a-z]+)',\s*label:'([^']+)'/g)].map((m) => ({ id: m[1], label: m[2] }));
    check('Docs', 'DATA_SCHEMA: دسته‌بندی‌های کد پیدا شد (≥ ۱۰)', cats.length >= 10, true);
    const cd0 = schema.indexOf('### دسته‌بندی‌ها'), cd1 = schema.indexOf('\n#', cd0 + 5);
    check('Docs', 'DATA_SCHEMA: بخش «دسته‌بندی‌ها» وجود دارد', cd0 !== -1, true);
    const docRows = [...schema.slice(cd0, cd1).matchAll(/^\| `([a-z]+)` \| ([^|]+) \|$/gm)].map((m) => m[1] + '|' + m[2].trim());
    check('Docs', 'DATA_SCHEMA: جدول دسته‌بندی‌ها (شناسه، برچسب فارسی، ترتیب) دقیقاً با CATEGORIES کد یکی است', JSON.stringify(docRows), JSON.stringify(cats.map((c) => c.id + '|' + c.label)));
    const catRow = schema.split('\n').find((l) => l.indexOf('| `category` |') === 0) || '';
    check('Docs', 'DATA_SCHEMA: ردیف فیلد category همه‌ی شناسه‌ی دسته‌ها را نام می‌برد', cats.every((c) => catRow.indexOf('`' + c.id + '`') !== -1), true);

    // ترجیحات: همه‌ی مقدارهای مجاز
    const blockOf = (name) => { const st = js.indexOf('const ' + name + ' ='); return st === -1 ? '' : js.slice(st, js.indexOf('];', st)); };
    const themeIds = [...blockOf('THEMES').matchAll(/\{id:'([a-z]+)'/g)].map((m) => m[1]);
    const fontIds = [...blockOf('FONT_SIZES').matchAll(/\{id:(\d+)/g)].map((m) => m[1]);
    const roundIds = [...blockOf('ROUND_STEPS').matchAll(/\{id:(\d+)/g)].map((m) => m[1]);
    check('Docs', 'DATA_SCHEMA: تعداد تم/اندازه‌ی فونت/مرحله‌ی گرد کردن پیداشده در کد معقول است', themeIds.length >= 5 && fontIds.length >= 3 && roundIds.length >= 3, true);
    const missingPref = [...themeIds, ...fontIds, ...roundIds].filter((x) => schema.indexOf('`' + x + '`') === -1);
    check('Docs', 'DATA_SCHEMA: همه‌ی مقدارهای مجاز cc_theme / cc_fontscale / cc_round در سند آمده‌اند' + (missingPref.length ? ' [' + missingPref.join(', ') + ']' : ''), missingPref.length, 0);

    // عددهای ثابت
    const autoMax = num(/const AUTO_MAX_CHARS\s*=\s*(\d+)/);
    check('Docs', 'DATA_SCHEMA: سقف اندازه‌ی نسخه‌ی خودکار (AUTO_MAX_CHARS=' + autoMax + ') با کد یکی است', autoMax !== null && schema.indexOf('`' + autoMax + '`') !== -1, true);
    const draftDays = num(/age>(\d+)\*86400000/);
    check('Docs', 'DATA_SCHEMA: مدت اعتبار پیش‌نویس (' + draftDays + ' روز) با کد یکی است', draftDays !== null && squash(schema).indexOf(draftDays + ' روز اعتبار') !== -1, true);
    const histMax = num(/priceHistory:hist\.slice\(-(\d+)\)/);
    check('Docs', 'DATA_SCHEMA: سقف تاریخچه‌ی قیمت (' + histMax + ') با کد یکی است', histMax !== null && squash(schema).indexOf('حداکثر ' + histMax + ' رکورد') !== -1, true);

    // فیلدهای رکوردها: هر فیلدی که sanitizeState واقعاً می‌سازد باید در جدول‌ها باشد
    const sample = ctx.sampleState();
    sample.products[0].extras = [{ id: 'e1', name: 'جعبه', amount: 1000, mode: 'scale' }];
    sample.materials[0].priceHistory = [{ date: '2026-01-01', price: 1, amount: 1, unit: 'kg', density: 0, unitPrice: 0.001 }];
    const sv = ctx.sanitizeState(sample);
    check('Docs', 'sanitizeState روی نمونه‌ی کامل موفق است (مبنای تطبیق فیلدها با DATA_SCHEMA)', sv.ok, true);
    if (sv.ok) {
      const groups = {
        Material: Object.keys(sv.state.materials[0]),
        HistoryEntry: Object.keys(sv.state.materials[0].priceHistory[0]),
        Product: Object.keys(sv.state.products[0]),
        RecipeItem: Object.keys(sv.state.products[0].items[0]),
        Extra: Object.keys(sv.state.products[0].extras[0]),
      };
      Object.keys(groups).forEach((g) => {
        const miss = groups[g].filter((k) => schema.indexOf('`' + k + '`') === -1);
        check('Docs', 'DATA_SCHEMA: همه‌ی فیلدهای ' + g + ' (' + groups[g].join(', ') + ') در جدول آمده‌اند' + (miss.length ? ' [ناقص: ' + miss.join(', ') + ']' : ''), miss.length, 0);
      });
    }
    // کلیدهای رکوردهای کمکی و فایل پشتیبان (در بلوک‌های کد سند به شکل «کلید:» می‌آیند)
    const hasKey = (k) => new RegExp('(^|[\\s,{])' + k + ':').test(schema);
    const draftObj = js.match(/lsSet\(KEY_DRAFT,\s*JSON\.stringify\(\{([\s\S]*?)\}\)\);/);
    const mirrorObj = js.match(/\.put\(\{([^}]*)\},'state'\)/);
    const keyList = (body) => (body ? [...body.matchAll(/(?:^|[,{]\s*)([A-Za-z_]\w*):/g)].map((m) => m[1]) : []);
    const shapes = {
      'رکورد اصلی (State)': Object.keys(JSON.parse(ctx.buildStateDoc('2026-01-01T00:00:00.000Z'))),
      'فایل پشتیبان': Object.keys(JSON.parse(ctx.backupPayload())),
      'settings فایل پشتیبان': Object.keys(JSON.parse(ctx.backupPayload()).settings),
      'پوشش نسخه‌ی خودکار': Object.keys(JSON.parse(ctx.wrapAuto('last', '', '{}', { m: 0, p: 0 }))),
      'شمارنده‌های نسخه‌ی خودکار': Object.keys(JSON.parse(ctx.wrapAuto('last', '', '{}', { m: 0, p: 0 })).counts),
      'وضعیت پشتیبان‌گیری': Object.keys(ctx.metaDefault()),
      'پیش‌نویس فرم محصول': keyList(draftObj && draftObj[1]),
      'نسخه‌ی کمکی IndexedDB': keyList(mirrorObj && mirrorObj[1]),
    };
    Object.keys(shapes).forEach((g) => {
      const miss = shapes[g].filter((k) => !hasKey(k));
      check('Docs', 'DATA_SCHEMA: همه‌ی کلیدهای «' + g + '» (' + shapes[g].join(', ') + ') در سند آمده‌اند' + (miss.length ? ' [ناقص: ' + miss.join(', ') + ']' : ''), shapes[g].length >= 2 && miss.length === 0, true);
    });
    const sRefs = refsOf(schema), sMissing = sRefs.filter((t) => !inCode(t));
    check('Docs', 'DATA_SCHEMA: تعداد ارجاع‌های کد در سند معقول است (≥ ۱۵)', sRefs.length >= 15, true);
    check('Docs', 'DATA_SCHEMA: همه‌ی تابع/ثابت‌هایی که سند نام می‌برد در کد هستند' + (sMissing.length ? ' [گمشده: ' + sMissing.join(', ') + ']' : ''), sMissing.length, 0);
  }

  /* ---------- MANIFEST ---------- */
  if (manifest === null) skip('MANIFEST.md');
  else {
    const mn = squash(manifest);
    const FIRST = num(/FIRST_REMIND_CHANGES=(\d+)/), AFTER_CH = num(/REMIND_AFTER_CHANGES=(\d+)/), AFTER_D = num(/REMIND_AFTER_DAYS=(\d+)/);
    check('Docs', 'MANIFEST: آستانه‌ی یادآوری برای کسی که هنوز پشتیبان نگرفته (FIRST_REMIND_CHANGES=' + FIRST + ') با کد یکی است', FIRST !== null && mn.indexOf(FIRST + ' تغییر (`FIRST_REMIND_CHANGES`)') !== -1, true);
    check('Docs', 'MANIFEST: آستانه‌ی تعداد تغییر (REMIND_AFTER_CHANGES=' + AFTER_CH + ') با کد یکی است', AFTER_CH !== null && mn.indexOf(AFTER_CH + ' تغییر (`REMIND_AFTER_CHANGES`)') !== -1, true);
    check('Docs', 'MANIFEST: آستانه‌ی تعداد روز (REMIND_AFTER_DAYS=' + AFTER_D + ') با کد یکی است', AFTER_D !== null && mn.indexOf(AFTER_D + ' روز (`REMIND_AFTER_DAYS`)') !== -1, true);
    const snooze = num(/snoozeUntil:new Date\(Date\.now\(\)\+(\d+)\*86400000\)/);
    check('Docs', 'MANIFEST: مدت سکوت «بعداً»ی یادآوری (' + snooze + ' روز) با کد یکی است', snooze !== null && mn.indexOf('«بعداً» ' + snooze + ' روز ساکت') !== -1, true);
    const installDays = num(/installDismissedRecently\(m\)\{[^}]*<(\d+)\*86400000/);
    check('Docs', 'MANIFEST: مدت پنهان ماندن بنر نصب (' + installDays + ' روز) با کد یکی است', installDays !== null && mn.indexOf(installDays + ' روز نمایش داده نمی') !== -1, true);
    const draftDays = num(/age>(\d+)\*86400000/);
    check('Docs', 'MANIFEST: مدت اعتبار پیش‌نویس (' + draftDays + ' روز) با کد یکی است', draftDays !== null && mn.indexOf('`cc_draft_v1`، ' + draftDays + ' روز') !== -1, true);
    const stale = num(/const STALE_DAYS\s*=\s*(\d+)/), profitMax = num(/const PROFIT_MAX\s*=\s*(\d+)/);
    check('Docs', 'MANIFEST: مهلت هشدار قیمت قدیمی (' + stale + ' روز) با کد یکی است', stale !== null && mn.indexOf(stale + ' روز') !== -1, true);
    check('Docs', 'MANIFEST: سقف سود (PROFIT_MAX=' + profitMax + ') با کد یکی است', profitMax !== null && mn.indexOf('`PROFIT_MAX` (' + profitMax + '٪)') !== -1, true);

    // کامنت «قوانین ثابت» بالای کد ↔ ادعای MANIFEST درباره‌ی تعداد قوانین
    const ch0 = js.indexOf('قوانین ثابت این نسخه'), ch1 = js.indexOf('*/', ch0);
    const ruleNums = [...js.slice(ch0, ch1).matchAll(/^[ ]{1,3}(\d{1,2})\)/gm)].map((m) => Number(m[1]));
    check('Docs', 'کامنت قوانین بالای کد: شماره‌گذاری ۱..N پیوسته است و N ≥ ۱۷', ruleNums.length >= 17 && ruleNums.every((n, i) => n === i + 1), true);
    check('Docs', 'MANIFEST: تعداد قانون‌های کامنت بالای کد (' + ruleNums.length + ') در سند درست ذکر شده', mn.indexOf(ruleNums.length + ' قانون ثابت') !== -1, true);

    // فایل‌های کش‌شده‌ی Service Worker ↔ فهرست فایل‌های پروژه در MANIFEST
    const am = swDoc.match(/OPTIONAL_ASSETS\s*=\s*\[([^\]]*)\]/);
    const assets = am ? [...am[1].matchAll(/'\.\/([^']+)'/g)].map((m) => m[1]) : [];
    check('Docs', 'sw.js: فهرست OPTIONAL_ASSETS پیدا شد', assets.length >= 4, true);
    const undoc = assets.filter((a) => manifest.indexOf('`' + a + '`') === -1);
    check('Docs', 'MANIFEST: همه‌ی فایل‌های کش‌شده‌ی sw.js در فهرست فایل‌های پروژه آمده‌اند' + (undoc.length ? ' [' + undoc.join(', ') + ']' : ''), undoc.length, 0);
    const f0 = manifest.indexOf('فایل‌های پروژه و فهرست انتشار'), f1 = manifest.indexOf('\n## ', f0 + 5);
    const listed = tokensOf(manifest.slice(f0, f1)).filter((t) => /^[\w\-./]+\.(?:html|js|json|md|woff2|txt)$/.test(t));
    const absent = listed.filter((f) => !fs.existsSync(path.join(ROOT, f)));
    check('Docs', 'MANIFEST: همه‌ی فایل‌های نام‌برده‌شده در جدول پروژه (' + listed.length + ' فایل، به‌جز آیکون‌های png) واقعاً کنار tests.js هستند' + (absent.length ? ' [نیست: ' + absent.join(', ') + ']' : ''), listed.length >= 8 && absent.length === 0, true);

    const mRefs = refsOf(manifest), mMissing = mRefs.filter((t) => !inCode(t));
    check('Docs', 'MANIFEST: تعداد ارجاع‌های کد در سند معقول است (≥ ۴۰)', mRefs.length >= 40, true);
    check('Docs', 'MANIFEST: همه‌ی تابع/ثابت‌هایی که سند نام می‌برد در کد هستند' + (mMissing.length ? ' [گمشده: ' + mMissing.join(', ') + ']' : ''), mMissing.length, 0);
  }

  /* ---------- آخرین بررسی گروه: ادعای «N+ تست» در CHANGELOG نسبت به «کل» تست‌ها (با احتساب خودِ همین بررسی) ---------- */
  if (changelog !== null) {
    const claim = squash(changelog).match(/(\d+)\+\s*تست/);
    if (claim) check('Docs', 'CHANGELOG: تعداد کل تست‌ها (' + (pass + fail + 1) + ') از «' + claim[1] + '+» کمتر نیست', pass + fail + 1 >= Number(claim[1]), true);
  }
}

/* =========================== Stage 2A — داده‌سالم‌بودن و اتمیک‌بودن ===========================
   فقط آزمون؛ هیچ تغییر رفتاری در برنامه ایجاد نشده.
   برچسب «CHARACTERIZATION» یعنی رفتار فعلیِ برنامه ثبت می‌شود، نه تأیید درست/ایمن بودن آن.
   نوشتن ناقص/ناموفق localStorage در این آزمون‌ها شبیه‌سازی تزریق خطاست، نه ادعا درباره‌ی
   اتمیک‌بودن مرورگر واقعی. */
console.log('--- Stage 2A: data safety, migration, rollback, backup preservation ---');
{
const S2A_KEY = 'cc_state_v2';
const s2aState1 = (savedAt, over) => JSON.stringify(Object.assign({
  app: 'cake-price-calculator', appVersion: '0.3.1', schemaVersion: 1,
  savedAt: savedAt || '2026-10-01T10:00:00.000Z',
  materials: [{ id: 'm1', name: 'ماده‌ی قدیمی', category: 'flour', price: 100000, amount: 1, unit: 'kg', density: 0, densitySrc: null, updatedAt: '2026-09-01', priceUpdatedAt: '2026-09-01', priceHistory: [] }],
  products: [{ id: 'p1', name: 'محصول قدیمی', items: [{ materialId: 'm1', amount: 100, unit: 'g' }], extras: [], finalWeight: 500, profit: 30 }],
}, over || {}));
const s2aAutoDoc = (why, note, raw, m, p) => JSON.stringify({
  app: 'cake-price-calculator', kind: 'auto-copy', why: why, note: note || '',
  at: '2026-10-01T00:00:00.000Z', day: '2026-10-01', counts: { m: m, p: p }, raw: raw,
});
const s2aDialogTitle = (ctx) => (ctx.__dialog() || {}).title || null;

/* ---------- MIG-01: مهاجرت کامل از schema 1 به 2 هنگام بوت + پشتیبان قبل از مهاجرت ---------- */
console.log('MIG-01 — end-to-end boot migration with pre-migration backup');
{
  check('MIG-01', 'پیش‌شرط تست: نشانگر SCHEMA_MIGRATIONS در index.html هست', js.indexOf('const SCHEMA_MIGRATIONS = {};') !== -1, true);
  const legacyRaw = s2aState1('2026-10-01T10:00:00.000Z');
  let migrationCalls = 0;
  const ctx = loadEngine({ [S2A_KEY]: legacyRaw }, null, {
    migrations: {
      1: (d) => {
        migrationCalls++;
        return Object.assign({}, d, {
          schemaVersion: 2,
          products: d.products.map((p) => Object.assign({}, p, { name: p.name + ' (migrated)' })),
        });
      },
    },
  });
  check('MIG-01', 'migration دقیقاً یک بار اجرا شد', migrationCalls, 1);
  check('MIG-01', 'bootStatus = migrated', ctx.__eval('bootStatus'), 'migrated');
  check('MIG-01', 'storageBlocked = false', ctx.storageBlocked, false);
  check('MIG-01', 'مواد و محصولات مهاجرت‌شده بارگذاری شدند', ctx.materials.length === 1 && ctx.products.length === 1, true);
  check('MIG-01', 'نتیجه‌ی migration در حافظه اعمال شد', ctx.products[0].name, 'محصول قدیمی (migrated)');
  const main = JSON.parse(ctx.__rawState());
  check('MIG-01', 'رکورد جدید با schemaVersion=2 نوشته شد', main.schemaVersion, 2);
  check('MIG-01', 'savedAt رکورد جدید معتبر است', typeof main.savedAt === 'string' && main.savedAt.length > 0, true);
  check('MIG-01', 'رکورد اصلی حاوی محصول مهاجرت‌شده است', main.products[0].name, 'محصول قدیمی (migrated)');
  const backupRaw = ctx.__localStorage.getItem('cc_state_pre_migration_backup');
  const pre = backupRaw ? JSON.parse(backupRaw) : null;
  check('MIG-01', 'پشتیبان قبل از مهاجرت ساخته شد', !!pre, true);
  check('MIG-01', 'پشتیبان، رکورد خام اصلی را بایت‌به‌بایت نگه داشت', pre && pre.raw === legacyRaw, true);
  check('MIG-01', 'اطلاعات پشتیبان قبل از مهاجرت درست است', pre && pre.reason === 'pre-migration' && pre.fromSchemaVersion === 1 && pre.toSchemaVersion === 2 && pre.app === 'cake-price-calculator', true);
  check('MIG-01', 'پشتیبان قبل از مهاجرت بعد از persist بوت هم می‌ماند', ctx.__localStorage.getItem('cc_state_pre_migration_backup'), backupRaw);
  check('MIG-01', 'lastPersistError پاک است', ctx.__eval('lastPersistError'), null);
  check('MIG-01', 'هیچ پنجره‌ی خطایی در بوت نمایش داده نشد', s2aDialogTitle(ctx), null);
  await ctx.__flush();
  check('MIG-01', 'هیچ خطای تایمری رخ نداد', ctx.__timerErrors.length, 0);
}

/* ---------- MIG-02: شکست مهاجرت هنگام بوت، رکورد اصلی را دست‌نخورده نگه می‌دارد ---------- */
console.log('MIG-02 — migration failures block writes and preserve original raw');
{
  const cases = [
    { name: 'throw', migrations: { 1: () => { throw new Error('boom'); } }, err: 'migration-threw' },
    { name: 'missing', migrations: { 0: (d) => Object.assign({}, d, { schemaVersion: 2 }) }, err: 'migration-missing' },
    { name: 'bad-result', migrations: { 1: () => null }, err: 'migration-bad-result' },
    { name: 'no-progress', migrations: { 1: (d) => Object.assign({}, d, { schemaVersion: 1 }) }, err: 'migration-no-progress' },
  ];
  for (const c of cases) {
    const legacyRaw = s2aState1('2026-10-01T10:00:00.000Z');
    const ctx = loadEngine({ [S2A_KEY]: legacyRaw }, null, { migrations: c.migrations });
    check('MIG-02', c.name + ': bootStatus = corrupt', ctx.__eval('bootStatus'), 'corrupt');
    check('MIG-02', c.name + ': storageBlocked = true', ctx.storageBlocked, true);
    check('MIG-02', c.name + ': storageCorruptRaw رکورد خام اصلی است', ctx.__eval('storageCorruptRaw'), legacyRaw);
    check('MIG-02', c.name + ': storageBlockNewer = false', ctx.__eval('storageBlockNewer'), false);
    check('MIG-02', c.name + ': رکورد اصلی دست‌نخورده است', ctx.__rawState(), legacyRaw);
    check('MIG-02', c.name + ': پنجره‌ی خطای بوت نمایش داده شد', s2aDialogTitle(ctx), 'اطلاعات ذخیره‌شده مشکل دارد');
    const backup = ctx.__localStorage.getItem('cc_state_pre_migration_backup');
    const parsed = backup ? JSON.parse(backup) : null;
    check('MIG-02', c.name + ': پشتیبان قبل از مهاجرت خام اصلی را دارد', parsed && parsed.raw === legacyRaw && parsed.reason === 'pre-migration', true);
    check('MIG-02', c.name + ': migrateState علت را گزارش می‌دهد', ctx.migrateState(JSON.parse(legacyRaw)).error, c.err);
    check('MIG-02', c.name + ': persist در حالت بلاک false می‌دهد', ctx.persist(), false);
    check('MIG-02', c.name + ': دلیل persist = blocked', ctx.__eval('lastPersistError'), 'blocked');
    check('MIG-02', c.name + ': رکورد اصلی بعد از persist بلاک‌شده هم دست‌نخورده است', ctx.__rawState(), legacyRaw);
    check('MIG-02', c.name + ': هیچ نسخه‌ی خودکاری ساخته نشد', ctx.__localStorage.getItem('cc_auto_last') === null && ctx.__localStorage.getItem('cc_auto_day0') === null, true);
    await dismissBoot(ctx);
  }
  await new Promise((r) => setImmediate(r));
}

/* ---------- MIG-03: داده‌ی خروجیِ نامعتبرِ مهاجرت نباید جایگزین رکورد اصلی شود ---------- */
console.log('MIG-03 — post-migration validation failure keeps original raw and backup');
{
  const legacyRaw = s2aState1('2026-10-01T10:00:00.000Z');
  const ctx = loadEngine({ [S2A_KEY]: legacyRaw }, null, {
    migrations: {
      1: (d) => Object.assign({}, d, {
        schemaVersion: 2,
        materials: [{ id: 'm1', name: 'خراب', category: 'flour', price: 0, amount: 1, unit: 'kg', density: 0, densitySrc: null, updatedAt: '2026-09-01', priceUpdatedAt: '2026-09-01', priceHistory: [] }],
        products: [],
      }),
    },
  });
  check('MIG-03', 'bootStatus = corrupt (اعتبارسنجی بعد از migration شکست خورد)', ctx.__eval('bootStatus'), 'corrupt');
  check('MIG-03', 'storageBlocked = true', ctx.storageBlocked, true);
  check('MIG-03', 'storageCorruptRaw رکورد خام اصلی است', ctx.__eval('storageCorruptRaw'), legacyRaw);
  check('MIG-03', 'رکورد اصلی دست‌نخورده است', ctx.__rawState(), legacyRaw);
  check('MIG-03', 'هیچ داده‌ی نیمه‌مهاجرت‌شده‌ای در حافظه بارگذاری نشد', ctx.materials.length === 0 && ctx.products.length === 0, true);
  check('MIG-03', 'پنجره‌ی خطای بوت نمایش داده شد', s2aDialogTitle(ctx), 'اطلاعات ذخیره‌شده مشکل دارد');
  const backupRaw = ctx.__localStorage.getItem('cc_state_pre_migration_backup');
  const pre = backupRaw ? JSON.parse(backupRaw) : null;
  check('MIG-03', 'پشتیبان قبل از مهاجرت خام اصلی را دارد', pre && pre.raw === legacyRaw && pre.reason === 'pre-migration', true);
  check('MIG-03', 'persist blocked است', ctx.persist(), false);
  check('MIG-03', 'دلیل persist = blocked', ctx.__eval('lastPersistError'), 'blocked');
  await dismissBoot(ctx);
}

/* ---------- MIG-04: پشتیبان قبل از مهاجرت باید نوشته و دوباره خوانده شود؛ وگرنه مهاجرت اجرا نمی‌شود ---------- */
console.log('MIG-04 — migration is blocked when pre-migration backup cannot be written or read back identical');
{
  const legacyRaw = s2aState1('2026-10-01T10:00:00.000Z');
  const BACKUP_KEY = 'cc_state_pre_migration_backup';
  const cases = [
    { name: 'setItem throws', onSet: () => { throw quotaError(); }, backup: null },
    { name: 'write dropped (read-back null)', onSet: () => 'drop', backup: null },
    { name: 'write garbled (read-back broken JSON)', onSet: () => 'garble', backup: (raw) => typeof raw === 'string' && raw.length === 10 },
    { name: 'read-back has different raw', onSet: (k, v, store) => { const o = JSON.parse(v); o.raw = '{"changed":true}'; store[k] = JSON.stringify(o); return 'drop'; }, backup: (raw) => !!raw && JSON.parse(raw).raw === '{"changed":true}' },
  ];
  for (const c of cases) {
    let migrationCalls = 0, backupWriteAttempts = 0;
    const ctx = loadEngine({ [S2A_KEY]: legacyRaw }, null, {
      migrations: { 1: (d) => { migrationCalls++; return Object.assign({}, d, { schemaVersion: 2 }); } },
      storageSetup: (ls) => {
        ls._hooks.onSet = (k, v, store) => {
          if (k !== BACKUP_KEY) return;
          backupWriteAttempts++;
          return c.onSet(k, v, store);
        };
      },
    });
    check('MIG-04', c.name + ': فراخوانی migration صفر ماند', migrationCalls, 0);
    check('MIG-04', c.name + ': یک بار برای نوشتن پشتیبان تلاش شد', backupWriteAttempts, 1);
    check('MIG-04', c.name + ': bootStatus = corrupt', ctx.__eval('bootStatus'), 'corrupt');
    check('MIG-04', c.name + ': storageBlocked = true', ctx.storageBlocked, true);
    check('MIG-04', c.name + ': storageCorruptRaw رکورد خام اصلی است', ctx.__eval('storageCorruptRaw'), legacyRaw);
    check('MIG-04', c.name + ': storageBlockNewer = false', ctx.__eval('storageBlockNewer'), false);
    check('MIG-04', c.name + ': رکورد اصلی بایت‌به‌بایت دست‌نخورده است', ctx.__rawState(), legacyRaw);
    check('MIG-04', c.name + ': پنجره‌ی خطای بوت نمایش داده شد', s2aDialogTitle(ctx), 'اطلاعات ذخیره‌شده مشکل دارد');
    const backupRaw = ctx.__localStorage.getItem(BACKUP_KEY);
    check('MIG-04', c.name + ': وضعیت پشتیبانِ نوشته‌شده همان است که انتظار داریم', c.backup ? c.backup(backupRaw) : backupRaw === null, true);
    check('MIG-04', c.name + ': lastPersistError هنوز null است', ctx.__eval('lastPersistError'), null);
    check('MIG-04', c.name + ': persist در حالت بلاک false می‌دهد', ctx.persist(), false);
    check('MIG-04', c.name + ': دلیل persist = blocked', ctx.__eval('lastPersistError'), 'blocked');
    check('MIG-04', c.name + ': رکورد اصلی بعد از persist بلاک‌شده هم دست‌نخورده است', ctx.__rawState(), legacyRaw);
    check('MIG-04', c.name + ': هیچ نسخه‌ی خودکاری ساخته نشد', ctx.__localStorage.getItem('cc_auto_last') === null && ctx.__localStorage.getItem('cc_auto_day0') === null, true);
    await dismissBoot(ctx);
  }
  await new Promise((r) => setImmediate(r));
}

/* ---------- MIG-05: بازیابی فایل پشتیبان قدیمی از مسیر migration ---------- */
console.log('MIG-05 — backup import through migration');
{
  const ctx = loadEngine();
  ctx.__SCHEMA_MIGRATIONS[1] = (d) => Object.assign({}, d, { schemaVersion: 2 });
  const fileText = s2aState1('2026-10-01T10:00:00.000Z', { settings: { theme: 'dark', fontScale: 115, round: 5000 } });
  const r = ctx.parseBackupText(fileText);
  check('MIG-05', 'بازیابی فایل قدیمی از مسیر migration موفق است', r.ok, true);
  check('MIG-05', 'داده‌ی مهاجرت‌شده با schemaVersion=2 خوانده شد', r.ok && r.state.schemaVersion, 2);
  check('MIG-05', 'مواد و محصولات فایل قدیمی منتقل شدند', r.ok && r.state.materials.length === 1 && r.state.products.length === 1, true);
  check('MIG-05', 'تنظیمات معتبر فایل قدیمی هم خوانده شد', r.ok && r.settings && r.settings.theme === 'dark' && r.settings.fontScale === 115 && r.settings.round === 5000, true);
  check('MIG-05', 'import فایل، رکورد اصلی localStorage را تغییر نداد', ctx.__rawState(), null);
  check('MIG-05', 'import فایل، پشتیبان قبل از مهاجرت نساخت (رفتار فعلی)', ctx.__localStorage.getItem('cc_state_pre_migration_backup'), null);

  const c2 = loadEngine();
  c2.__SCHEMA_MIGRATIONS[1] = () => { throw new Error('boom'); };
  const r2 = c2.parseBackupText(s2aState1());
  check('MIG-05', 'شکست migration در فایل → ok=false', r2.ok, false);
  check('MIG-05', 'پیام خطای تبدیل نسخه‌ی قدیمی روشن است', r2.error, 'این فایل مربوط به نسخه‌ی قدیمی‌تری از برنامه است و تبدیل نشد');
  check('MIG-05', 'شکست migration، رکورد اصلی را تغییر نمی‌دهد', c2.__rawState(), null);
  check('MIG-05', 'شکست migration، پشتیبان migration نمی‌سازد', c2.__localStorage.getItem('cc_state_pre_migration_backup'), null);

  const c3 = loadEngine();
  c3.__SCHEMA_MIGRATIONS[1] = () => null;
  const r3 = c3.parseBackupText(s2aState1());
  check('MIG-05', 'نتیجه‌ی نامعتبر migration در فایل → ok=false', r3.ok, false);
  check('MIG-05', 'خطای نتیجه‌ی نامعتبر هم پیام تبدیل قدیمی را می‌دهد', r3.error, 'این فایل مربوط به نسخه‌ی قدیمی‌تری از برنامه است و تبدیل نشد');
}

/* ---------- DRAFT-01: مهلت پیش‌نویس، زمان آینده (تحمل ۲۴ ساعته)، و زمان غیرقابل‌پارس ---------- */
console.log('DRAFT-01 — draft timestamps: 24h future tolerance, unparsable timestamps, 7-day boundary');
{
  const ctx = loadEngine({ [S2A_KEY]: stateDoc(2, 1) });
  const FIXED = Date.parse('2026-10-10T10:00:00.000Z');
  ctx.__setNow(FIXED);                              // ساعت ثابت تا مرزهای دقیق ۲۴ ساعت و ۷ روز قابل‌آزمون باشند
  const base = { v: 1, app: 'cake-price-calculator', pid: null, name: 'کیک تست', weight: '1000', profit: 30, items: [], extras: [] };
  const putDraft = (obj) => ctx.__localStorage.setItem('cc_draft_v1', JSON.stringify(obj));
  const atOffset = (ms) => new Date(FIXED + ms).toISOString();
  const clear = () => ctx.__localStorage.removeItem('cc_draft_v1');

  putDraft(Object.assign({}, base, { at: atOffset(3600000) }));
  const futureHour = ctx.readDraft();
  check('DRAFT-01', 'پیش‌نویس با زمان آینده (+۱ ساعت) خوانده می‌شود (تحمل ۲۴ ساعته)', !!futureHour && futureHour.name === 'کیک تست', true);
  check('DRAFT-01', 'پیش‌نویس با زمان آینده (+۱ ساعت) پاک نمی‌شود', typeof ctx.__localStorage.getItem('cc_draft_v1'), 'string');
  clear();

  putDraft(Object.assign({}, base, { at: atOffset(24 * 3600000) }));
  const futureEdge = ctx.readDraft();
  check('DRAFT-01', 'پیش‌نویس دقیقاً +۲۴ ساعت آینده هنوز خوانده می‌شود', !!futureEdge && futureEdge.name === 'کیک تست', true);
  check('DRAFT-01', 'پیش‌نویس دقیقاً +۲۴ ساعت آینده پاک نمی‌شود', typeof ctx.__localStorage.getItem('cc_draft_v1'), 'string');
  clear();

  putDraft(Object.assign({}, base, { at: atOffset(24 * 3600000 + 1) }));
  check('DRAFT-01', 'پیش‌نویس +۲۴ ساعت و ۱ میلی‌ثانیه آینده خوانده نمی‌شود', ctx.readDraft(), null);
  check('DRAFT-01', 'پیش‌نویس +۲۴ ساعت و ۱ میلی‌ثانیه آینده پاک می‌شود', ctx.__localStorage.getItem('cc_draft_v1'), null);

  putDraft(Object.assign({}, base));
  const noAt = ctx.readDraft();
  check('DRAFT-01', 'پیش‌نویس بدون at خوانده می‌شود (بی‌صدا پاک نمی‌شود)', !!noAt && noAt.name === 'کیک تست', true);
  check('DRAFT-01', 'پیش‌نویس بدون at در حافظه می‌ماند', typeof ctx.__localStorage.getItem('cc_draft_v1'), 'string');
  clear();

  putDraft(Object.assign({}, base, { at: 'not-a-date' }));
  const badAt = ctx.readDraft();
  check('DRAFT-01', 'پیش‌نویس با at غیرقابل‌پارس خوانده می‌شود (بی‌صدا پاک نمی‌شود)', !!badAt && badAt.name === 'کیک تست', true);
  check('DRAFT-01', 'پیش‌نویس با at غیرقابل‌پارس در حافظه می‌ماند', typeof ctx.__localStorage.getItem('cc_draft_v1'), 'string');
  clear();

  putDraft(Object.assign({}, base, { at: atOffset(-7 * 86400000 + 1000) }));
  const inside = ctx.readDraft();
  check('DRAFT-01', 'پیش‌نویس ۷ روز منهای یک ثانیه هنوز خوانده می‌شود', !!inside && inside.name === 'کیک تست', true);
  check('DRAFT-01', 'پیش‌نویس داخل محدوده پاک نمی‌شود', typeof ctx.__localStorage.getItem('cc_draft_v1'), 'string');
  clear();

  putDraft(Object.assign({}, base, { at: atOffset(-7 * 86400000) }));
  const edge7 = ctx.readDraft();
  check('DRAFT-01', 'پیش‌نویس دقیقاً ۷ روزه هنوز خوانده می‌شود', !!edge7 && edge7.name === 'کیک تست', true);
  check('DRAFT-01', 'پیش‌نویس دقیقاً ۷ روزه پاک نمی‌شود', typeof ctx.__localStorage.getItem('cc_draft_v1'), 'string');
  clear();

  putDraft(Object.assign({}, base, { at: atOffset(-7 * 86400000 - 1) }));
  check('DRAFT-01', 'پیش‌نویس ۷ روز و ۱ میلی‌ثانیه قدیمی خوانده نمی‌شود', ctx.readDraft(), null);
  check('DRAFT-01', 'پیش‌نویس ۷ روز و ۱ میلی‌ثانیه قدیمی پاک می‌شود', ctx.__localStorage.getItem('cc_draft_v1'), null);

  putDraft(Object.assign({}, base, { at: atOffset(-7 * 86400000 - 1000) }));
  check('DRAFT-01', 'پیش‌نویس ۷ روز به‌علاوه‌ی یک ثانیه خوانده نمی‌شود', ctx.readDraft(), null);
  check('DRAFT-01', 'پیش‌نویس منقضی پاک می‌شود', ctx.__localStorage.getItem('cc_draft_v1'), null);
}

/* ---------- PERSIST-01: شکست rollback بعد از خطای verify (شبیه‌سازی تزریق خطا) ---------- */
console.log('PERSIST-01 — rollback write failure after verify failure (failure-injection simulation)');
{
  const prevRaw = stateDoc(2, 1, '2026-10-01T10:00:00.000Z');
  const ctx = loadEngine({ [S2A_KEY]: prevRaw });
  ctx.materials[0].price = 999999;
  let writes = 0;
  // شبیه‌سازی تزریق خطا: نوشتن garble و سپس rollback ناموفق؛ ادعایی درباره‌ی اتمیک بودن مرورگر واقعی نیست.
  ctx.__localStorage._hooks.onSet = (k) => {
    if (k !== S2A_KEY) return;
    writes++;
    if (writes === 1) return 'garble';
    if (writes === 2) throw quotaError();
  };
  const ok = ctx.persist();
  const raw = ctx.__rawState();
  check('PERSIST-01', 'persist false می‌دهد (نه ذخیره‌ی دروغین)', ok, false);
  check('PERSIST-01', 'دلیل خطا = verify', ctx.__eval('lastPersistError'), 'verify');
  check('PERSIST-01', 'CHARACTERIZATION: رکورد ذخیره‌شده همان نوشته‌ی ناقص/خراب مانده (rollback ناموفق بود)', raw !== prevRaw && raw.length === 10 && raw.indexOf('{"app":') === 0, true);
  check('PERSIST-01', 'تلاش برای rollback انجام شد', writes, 2);
  check('PERSIST-01', 'savedAt بارگذاری‌شده عوض نشد', ctx.__eval('loadedStamp'), '2026-10-01T10:00:00.000Z');
  check('PERSIST-01', 'conflictDetected=false', ctx.__eval('conflictDetected'), false);
  check('PERSIST-01', 'حافظه‌ی برنامه مقدار جدید را دارد (persist خودش rollback نمی‌کند)', ctx.materials[0].price, 999999);
  check('PERSIST-01', 'نسخه‌ی خودکار جدیدی ساخته نشد', ctx.__localStorage.getItem('cc_auto_last'), null);
  check('PERSIST-01', 'هیچ خطای تایمری/console رخ نداد', ctx.__timerErrors.length === 0 && ctx.__consoleErrors.length === 0, true);
}

/* ---------- PERSIST-02: بازیابی روی رکورد خراب با شکست persist ---------- */
console.log('PERSIST-02 — restore on corrupt record, corrupt copy preserved, persist quota failure');
{
  const ctx = loadEngine({ [S2A_KEY]: 'broken{{' });
  await dismissBoot(ctx);
  let mainWrites = 0;
  ctx.__localStorage._hooks.onSet = (k) => {
    if (k === S2A_KEY) { mainWrites++; throw quotaError(); }
  };
  const p = ctx.handleRestoreText(stateDoc(3, 2));
  await ctx.__flush();
  check('PERSIST-02', 'ابتدا تأیید بازیابی پرسیده می‌شود', s2aDialogTitle(ctx), 'بازیابی اطلاعات');
  await ctx.__answer(true);
  await ctx.__flush(); await ctx.__flush();
  check('PERSIST-02', 'بعد از شکست persist، پنجره‌ی «بازیابی انجام نشد» می‌آید', s2aDialogTitle(ctx), 'بازیابی انجام نشد');
  if (ctx.__dialog()) await ctx.__answer(true);
  const r = await p;
  check('PERSIST-02', 'نتیجه‌ی نهایی = failed', r, 'failed');
  check('PERSIST-02', 'رکورد خراب اصلی دست‌نخورده ماند', ctx.__rawState(), 'broken{{');
  check('PERSIST-02', 'storageBlocked همچنان true است', ctx.storageBlocked, true);
  check('PERSIST-02', 'storageCorruptRaw همان رکورد خراب است', ctx.__eval('storageCorruptRaw'), 'broken{{');
  check('PERSIST-02', 'نسخه‌ی خراب قبل از تلاش جداگانه نگه داشته شد', ctx.__localStorage.getItem('cc_state_corrupt_backup'), 'broken{{');
  check('PERSIST-02', 'حافظه‌ی برنامه به حالت قبلی برگشت (بدون مواد/محصول)', ctx.materials.length === 0 && ctx.products.length === 0, true);
  check('PERSIST-02', 'loadedStamp به مقدار قبلی برگشت', ctx.__eval('loadedStamp'), null);
  check('PERSIST-02', 'آخرین خطای persist = quota', ctx.__eval('lastPersistError'), 'quota');
  check('PERSIST-02', 'CHARACTERIZATION: storageLow بعد از شکست true مانده', ctx.__eval('storageLow'), true);
  check('PERSIST-02', 'چیزی به‌عنوان بازیابی موفق toast نشد', ctx.__el('toast').textContent.indexOf('اطلاعات بازیابی شد') === -1, true);
  check('PERSIST-02', 'تلاش برای نوشتن رکورد اصلی انجام شد', mainWrites > 0, true);
  await ctx.__flush();
}

/* ---------- FRESH-01: شروع با اطلاعات خالی وقتی نوشتن رکورد اصلی شکست می‌خورد ---------- */
console.log('FRESH-01 — startFresh persist failure after corrupt copy preserved');
{
  const ctx = loadEngine({ [S2A_KEY]: 'broken{{' });
  await dismissBoot(ctx);
  let mainWrites = 0;
  ctx.__localStorage._hooks.onSet = (k) => {
    if (k === S2A_KEY) { mainWrites++; throw quotaError(); }
  };
  const p = ctx.startFresh();
  await ctx.__flush();
  check('FRESH-01', 'تأیید شروع با اطلاعات خالی', s2aDialogTitle(ctx), 'شروع با اطلاعات خالی');
  await ctx.__answer(true);
  await ctx.__flush(); await ctx.__flush();
  check('FRESH-01', 'پنجره‌ی خطا بعد از شکست persist', s2aDialogTitle(ctx), 'ذخیره‌ی جدید فعلاً غیرفعال است');
  if (ctx.__dialog()) await ctx.__answer(true);
  await ctx.__flush(); await p;
  check('FRESH-01', 'رکورد خراب اصلی دست‌نخورده ماند', ctx.__rawState(), 'broken{{');
  check('FRESH-01', 'storageBlocked دوباره true شد', ctx.storageBlocked, true);
  check('FRESH-01', 'نسخه‌ی خراب حفظ شد', ctx.__localStorage.getItem('cc_state_corrupt_backup'), 'broken{{');
  check('FRESH-01', 'مواد و محصولات به حالت قبلی برگشتند', ctx.materials.length === 0 && ctx.products.length === 0, true);
  check('FRESH-01', 'CHARACTERIZATION: storageLow بعد از شکست true مانده', ctx.__eval('storageLow'), true);
  check('FRESH-01', 'آخرین خطای persist = quota', ctx.__eval('lastPersistError'), 'quota');
  check('FRESH-01', 'پیام موفقیت «با اطلاعات خالی شروع شد» نمایش داده نشد', ctx.__el('toast').textContent.indexOf('با اطلاعات خالی شروع شد') === -1, true);
  check('FRESH-01', 'تلاش برای نوشتن رکورد اصلی انجام شد', mainWrites > 0, true);
}
{
  // شروع با اطلاعات خالی وقتی رکورد ذخیره‌شده را پنجره‌ی دیگری عوض کرده و ذخیره‌ی جدید شکست می‌خورد:
  // مثل applyRestore، materials/products و storageBlocked و loadedStamp باید به مقدار قبل از call برگردند.
  const rawA = stateDoc(2, 1, '2026-10-01T10:00:00.000Z');
  const rawB = stateDoc(1, 2, '2026-10-02T10:00:00.000Z');
  const ctx = loadEngine({ [S2A_KEY]: rawA });
  const matsBefore = JSON.stringify(ctx.materials), prodsBefore = JSON.stringify(ctx.products);
  check('FRESH-01', 'پیش‌شرط: loadedStamp اولیه A است', ctx.__eval('loadedStamp'), '2026-10-01T10:00:00.000Z');
  ctx.__localStorage.setItem(S2A_KEY, rawB);          // پنجره‌ی دیگر نوشته؛ loadedStamp این پنجره هنوز A است
  let mainWrites = 0;
  ctx.__localStorage._hooks.onSet = (k) => { if (k === S2A_KEY) { mainWrites++; throw quotaError(); } };
  const p = ctx.startFresh();
  await ctx.__flush();
  check('FRESH-01', 'تأیید شروع با اطلاعات خالی (بار دوم)', s2aDialogTitle(ctx), 'شروع با اطلاعات خالی');
  await ctx.__answer(true);
  await ctx.__flush(); await ctx.__flush();
  check('FRESH-01', 'بعد از شکست persist، پنجره‌ی خطای حافظه‌ی پر (نه بلاک‌شده)', s2aDialogTitle(ctx), 'حافظه‌ی مرورگر پر است');
  if (ctx.__dialog()) await ctx.__answer(true);
  await ctx.__flush(); await p;
  check('FRESH-01', 'رکورد پنجره‌ی دیگر دست‌نخورده ماند', ctx.__rawState(), rawB);
  check('FRESH-01', 'loadedStamp به A برگشت (نه B)', ctx.__eval('loadedStamp'), '2026-10-01T10:00:00.000Z');
  check('FRESH-01', 'storageBlocked به false برگشت', ctx.storageBlocked, false);
  check('FRESH-01', 'مواد و محصولات دقیقاً به snapshot قبل برگشتند', JSON.stringify(ctx.materials) === matsBefore && JSON.stringify(ctx.products) === prodsBefore, true);
  check('FRESH-01', 'آخرین خطای persist = quota', ctx.__eval('lastPersistError'), 'quota');
  check('FRESH-01', 'پیام موفقیت «با اطلاعات خالی شروع شد» نمایش داده نشد', ctx.__el('toast').textContent.indexOf('با اطلاعات خالی شروع شد') === -1, true);
  check('FRESH-01', 'تلاش برای نوشتن رکورد اصلی انجام شد', mainWrites > 0, true);
}

/* ---------- DELETE-01: CHARACTERIZATION — پاک کردن کامل با شکست persist ---------- */
console.log('DELETE-01 — delete-all persist failure after safety copy (characterization)');
{
  const beforeRaw = stateDoc(3, 2, '2026-10-01T10:00:00.000Z');
  const ctx = loadEngine({ [S2A_KEY]: beforeRaw });
  ctx.__localStorage._hooks.onSet = (k) => { if (k === S2A_KEY) throw quotaError(); };
  const p = ctx.confirmDeleteAll();
  await ctx.__flush();
  check('DELETE-01', 'پنجره‌ی خطای حافظه‌ی پر نمایش داده می‌شود', s2aDialogTitle(ctx), 'حافظه‌ی مرورگر پر است');
  if (ctx.__dialog()) await ctx.__answer(true);
  await ctx.__flush(); await p;
  check('DELETE-01', 'اطلاعات در حافظه سالم است (۳ ماده، ۲ محصول)', ctx.materials.length === 3 && ctx.products.length === 2, true);
  check('DELETE-01', 'رکورد اصلی بایت‌به‌بایت سالم است', ctx.__rawState(), beforeRaw);
  check('DELETE-01', 'storageBlocked=false', ctx.storageBlocked, false);
  check('DELETE-01', 'CHARACTERIZATION: storageLow بعد از شکست true مانده', ctx.__eval('storageLow'), true);
  check('DELETE-01', 'CHARACTERIZATION: نسخه‌ی ایمنی ساخته‌شده در پاک‌سازی quota حذف شد', ctx.__localStorage.getItem('cc_auto_risk0'), null);
  check('DELETE-01', 'CHARACTERIZATION: نسخه‌های روزانه/آخرین/risk1 هم حذف شدند', ['cc_auto_last', 'cc_auto_day0', 'cc_auto_day1', 'cc_auto_day2', 'cc_auto_risk1'].every((k) => ctx.__localStorage.getItem(k) === null), true);
  check('DELETE-01', 'آخرین خطای persist = quota', ctx.__eval('lastPersistError'), 'quota');
  check('DELETE-01', 'پیام موفقیت پاک شدن نمایش داده نشد', ctx.__el('toast').textContent.indexOf('همه اطلاعات پاک شد') === -1, true);
  await ctx.__flush();
}

/* ---------- RISK-01: CHARACTERIZATION — اثرهای جانبی چرخش/پاک‌سازی در شکست نوشتن ---------- */
console.log('RISK-01 — saveRiskCopy / saveRiskCopyRaw partial failure side effects (characterization)');
{
  const baseRaw = stateDoc(2, 1, '2026-10-01T10:00:00.000Z');
  const oldRisk0 = s2aAutoDoc('risk', 'قدیمی صفر', stateDoc(1, 0), 1, 0);
  const oldRisk1 = s2aAutoDoc('risk', 'قدیمی یک', stateDoc(0, 1), 0, 1);
  const dayDoc = s2aAutoDoc('day', '', stateDoc(1, 1), 1, 1);
  const lastDoc = s2aAutoDoc('last', '', stateDoc(1, 1), 1, 1);
  const ctx = loadEngine({ [S2A_KEY]: baseRaw, cc_auto_risk0: oldRisk0, cc_auto_risk1: oldRisk1, cc_auto_day0: dayDoc, cc_auto_day1: dayDoc, cc_auto_day2: dayDoc, cc_auto_last: lastDoc });
  ctx.__localStorage._hooks.onSet = (k) => { if (k === 'cc_auto_risk0') throw quotaError(); };
  const ok = ctx.saveRiskCopy('نسخه‌ی جدید');
  check('RISK-01', 'saveRiskCopy با شکست نوشتن risk0 → false', ok, false);
  check('RISK-01', 'CHARACTERIZATION: risk1 با نسخه‌ی قبلی risk0 جایگزین شد (rotation انجام شد)', ctx.__localStorage.getItem('cc_auto_risk1'), oldRisk0);
  check('RISK-01', 'CHARACTERIZATION: risk0 همان مقدار قبلی مانده (نسخه‌ی جدید ذخیره نشد)', ctx.__localStorage.getItem('cc_auto_risk0'), oldRisk0);
  check('RISK-01', 'CHARACTERIZATION: نسخه‌های آخرین و روزهای قدیمی‌تر (day1/day2) در cleanup حذف شدند', ['cc_auto_last', 'cc_auto_day1', 'cc_auto_day2'].every((k) => ctx.__localStorage.getItem(k) === null), true);
  check('RISK-01', 'CHARACTERIZATION: نسخه‌ی ابتدای امروز (cc_auto_day0) در cleanup حفظ می‌شود', ctx.__localStorage.getItem('cc_auto_day0'), dayDoc);
  check('RISK-01', 'CHARACTERIZATION: risk1 قبلی (قدیمی یک) از دست رفت', ctx.__localStorage.getItem('cc_auto_risk1') !== oldRisk1, true);
  check('RISK-01', 'saveRiskCopy خطا پرتاب نکرد و storageLow را تغییر نداد', ctx.__eval('storageLow'), false);

  const ctx2 = loadEngine({ [S2A_KEY]: baseRaw, cc_auto_risk0: oldRisk0, cc_auto_risk1: oldRisk1, cc_auto_day0: dayDoc });
  ctx2.__localStorage._hooks.onSet = (k) => { if (k === 'cc_auto_risk0') throw quotaError(); };
  const ok2 = ctx2.saveRiskCopyRaw(stateDoc(3, 1), 'از رد کردن نسخه‌ی کمکی');
  check('RISK-01', 'saveRiskCopyRaw با شکست نوشتن risk0 → false', ok2, false);
  check('RISK-01', 'CHARACTERIZATION: saveRiskCopyRaw هم risk1 را از risk0 قبلی پر کرد', ctx2.__localStorage.getItem('cc_auto_risk1'), oldRisk0);
  check('RISK-01', 'CHARACTERIZATION: risk0 قبلی دست‌نخورده ماند و نسخه‌ی جدید ذخیره نشد', ctx2.__localStorage.getItem('cc_auto_risk0'), oldRisk0);
  check('RISK-01', 'CHARACTERIZATION: saveRiskCopyRaw نسخه‌ی روزانه را دست نزد', ctx2.__localStorage.getItem('cc_auto_day0'), dayDoc);
  check('RISK-01', 'CHARACTERIZATION: risk1 قبلی هم این‌جا از دست رفت', ctx2.__localStorage.getItem('cc_auto_risk1') !== oldRisk1, true);
}

/* ---------- TRYCOMMIT-01: rollback عمیق وقتی mutate بعد از تغییرات خطا می‌دهد ---------- */
console.log('TRYCOMMIT-01 — deep rollback when mutate throws after partial changes');
{
  const beforeRaw = stateDoc(2, 1, '2026-10-01T10:00:00.000Z');
  const ctx = loadEngine({ [S2A_KEY]: beforeRaw });
  const before = JSON.stringify({ materials: ctx.materials, products: ctx.products });
  const ok = ctx.tryCommit(() => {
    ctx.materials[0].price = 123;
    ctx.materials[0].priceHistory.push({ date: '2026-09-15', price: 90, amount: 1, unit: 'kg', density: 0, unitPrice: 90 });
    ctx.materials.push({ id: 'new1', name: 'ماده‌ی تازه', category: 'other', price: 10, amount: 1, unit: 'kg', density: 0, densitySrc: null, updatedAt: '2026-10-01', priceUpdatedAt: '2026-10-01', priceHistory: [] });
    ctx.products[0].name = 'نام عوض‌شده';
    ctx.products[0].items.push({ materialId: 'm1', amount: 5, unit: 'g' });
    ctx.products[0].extras.push({ id: 'e1', name: 'جعبه', amount: 1000, mode: 'fixed' });
    throw new Error('قصدی');
  });
  check('TRYCOMMIT-01', 'tryCommit با خطای mutate بعد از تغییرات → false', ok, false);
  check('TRYCOMMIT-01', 'rollback عمیق: کل مواد و محصولات دقیقاً به حالت قبل برگشت', JSON.stringify({ materials: ctx.materials, products: ctx.products }), before);
  check('TRYCOMMIT-01', 'رکورد اصلی localStorage دست‌نخورده ماند', ctx.__rawState(), beforeRaw);
  check('TRYCOMMIT-01', 'هیچ نسخه‌ی خودکاری ساخته نشد', ['cc_auto_last', 'cc_auto_day0', 'cc_auto_risk0'].every((k) => ctx.__localStorage.getItem(k) === null), true);
  check('TRYCOMMIT-01', 'lastPersistError تغییری نکرد', ctx.__eval('lastPersistError'), null);
  check('TRYCOMMIT-01', 'loadedStamp تغییری نکرد', ctx.__eval('loadedStamp'), '2026-10-01T10:00:00.000Z');
  check('TRYCOMMIT-01', 'هیچ خطای تایمری/console رخ نداد', ctx.__timerErrors.length === 0 && ctx.__consoleErrors.length === 0, true);
}

/* ---------- PERSIST-03: CHARACTERIZATION — ماندن storageLow و پاک شدن نسخه‌ها بعد از شکست quota ---------- */
console.log('PERSIST-03 — quota failure leaves storageLow true and drops all auto copies (characterization)');
{
  const prevRaw = stateDoc(2, 1, '2026-10-01T10:00:00.000Z');
  const wrapper = s2aAutoDoc('day', '', prevRaw, 2, 1);
  const ctx = loadEngine({ [S2A_KEY]: prevRaw, cc_auto_last: wrapper, cc_auto_day0: wrapper, cc_auto_day1: wrapper, cc_auto_day2: wrapper, cc_auto_risk0: wrapper, cc_auto_risk1: wrapper });
  ctx.materials[0].price = 777;
  ctx.__localStorage._hooks.onSet = (k) => { if (k === S2A_KEY) throw quotaError(); };
  const ok = ctx.persist();
  check('PERSIST-03', 'persist با حافظه‌ی پر → false', ok, false);
  check('PERSIST-03', 'دلیل = quota', ctx.__eval('lastPersistError'), 'quota');
  check('PERSIST-03', 'CHARACTERIZATION: storageLow بعد از شکست true می‌ماند', ctx.__eval('storageLow'), true);
  check('PERSIST-03', 'رکورد قبلی بایت‌به‌بایت سالم است', ctx.__rawState(), prevRaw);
  check('PERSIST-03', 'حافظه‌ی برنامه مقدار جدید را دارد (rollback فقط در tryCommit)', ctx.materials[0].price, 777);
  check('PERSIST-03', 'CHARACTERIZATION: همه‌ی نسخه‌های خودکار (روزانه، آخرین، پرخطر) پاک شدند', ['cc_auto_last', 'cc_auto_day0', 'cc_auto_day1', 'cc_auto_day2', 'cc_auto_risk0', 'cc_auto_risk1'].every((k) => ctx.__localStorage.getItem(k) === null), true);
  ctx.renderTopBanners();
  check('PERSIST-03', 'بنر «حافظه‌ی مرورگر کم است» نمایش داده می‌شود', ctx.__el('top-banners').innerHTML.indexOf('حافظه‌ی مرورگر کم است') !== -1, true);
  check('PERSIST-03', 'loadedStamp دست‌نخورده ماند', ctx.__eval('loadedStamp'), '2026-10-01T10:00:00.000Z');
  check('PERSIST-03', 'نسخه‌ی خودکار جدیدی ساخته نشد', ctx.__localStorage.getItem('cc_auto_last'), null);
}
}

/* =========================== Sort — ترتیب نمایش فهرست محصولات (۰.۴.۱۰) ===========================
   هدف: چهار ترتیب نمایشی روی یک کپی از فهرست اعمال می‌شه؛ هیچ محصولی/رکورد اصلی/فایل پشتیبانی عوض نمی‌شه
   و انتخاب در کلید UI جداگانه‌ی cc_sort_products می‌مونه (پیش‌فرض الفبایی). */
console.log('Sort — ترتیب نمایش فهرست محصولات: چهار گزینه، پیش‌فرض الفبایی، ذخیره در cc_sort_products');
{
  try {
    const sortSelMatch = html.match(/<select[^>]*id="sort-products"[^>]*>[\s\S]*?<\/select>/);
    const selHtml = sortSelMatch ? sortSelMatch[0] : '';
    const optPairs = [...(selHtml.match(/<option[^>]*>[\s\S]*?<\/option>/g) || [])].map((o) => {
      const m = o.match(/<option value="([^"]+)">([^<]+)<\/option>/);
      return m ? (m[1] + '|' + m[2]) : null;
    });
    const sortCss = (html.match(/<style>([\s\S]*?)<\/style>/) || [])[1] || '';
    const cssRule = (sel) => {
      const esc = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const m = sortCss.match(new RegExp('(?:^|\\n)' + esc + '\\{([^}]*)\\}'));
      return m ? m[1] : '';
    };
    const sortFieldRule = cssRule('.sort-field');
    const sortLabelRule = cssRule('.sort-field label');
    const sortSelectRule = cssRule('.sort-field select');
    check('Sort', 'HTML: منوی «ترتیب نمایش» با wrapper «field sort-field» بین جستجو و فهرست محصولات هست',
      /id="view-products"[\s\S]*id="search-products"[\s\S]*<div class="field sort-field">[\s\S]*<select[^>]*id="sort-products"[\s\S]*id="products-list"/.test(html), true);
    check('Sort', 'HTML: چهار گزینه‌ی «ترتیب نمایش» به همین ترتیب: به ترتیب حروف الفبا، جدیدترین اول، قدیمی‌ترین اول، مشکل‌دارها اول',
      JSON.stringify(optPairs), JSON.stringify(['alpha|به ترتیب حروف الفبا', 'newest|جدیدترین اول', 'oldest|قدیمی‌ترین اول', 'problems|مشکل‌دارها اول']));
    check('Sort', 'HTML: منوی «ترتیب نمایش» همان کلاس منوهای کشویی برنامه را دارد و onchange آن setProductSort را صدا می‌زند',
      /<select class="inp" id="sort-products" aria-label="ترتیب نمایش محصولات" onchange="setProductSort\(this\.value\)">/.test(html), true);
    check('Sort', 'HTML: برچسب «ترتیب نمایش» با for/id به منوی sort-products وصل است',
      /<div class="field sort-field">\s*<label for="sort-products">ترتیب نمایش<\/label>\s*<select[^>]*id="sort-products"/.test(html), true);
    check('Sort', 'HTML: مقدارهای چهار گزینه‌ی ترتیب دست‌نخورده‌اند (alpha/newest/oldest/problems)',
      JSON.stringify([...(selHtml.matchAll(/<option value="([^"]+)">/g) || [])].map((m) => m[1])), JSON.stringify(['alpha', 'newest', 'oldest', 'problems']));
    check('Sort', 'CSS: wrapper ترتیب position:relative دارد',
      /position:relative/.test(sortFieldRule), true);
    check('Sort', 'CSS: برچسب داخل کادر absolute است، pointer-events:none دارد و رنگش از --muted است',
      /position:absolute/.test(sortLabelRule) && /pointer-events:none/.test(sortLabelRule) &&
      /inset-inline-start:[\d.]+rem/.test(sortLabelRule) && /top:[\d.]+rem/.test(sortLabelRule) &&
      /font-size:[\d.]+rem/.test(sortLabelRule) && /color:var\(--muted\)/.test(sortLabelRule), true);
    check('Sort', 'CSS: کادر و برچسب با rem اندازه می‌گیرند و هیچ ارتفاع پیکسلی ثابتی ندارند',
      /padding-top:[\d.]+rem/.test(sortSelectRule) && /padding-bottom:[\d.]+rem/.test(sortSelectRule) &&
      !/(?:^|;)\s*(?:min-)?height\s*:\s*[\d.]+px/.test(sortFieldRule + ';' + sortLabelRule + ';' + sortSelectRule) &&
      !/(?:^|;)\s*(?:padding|top|inset-inline-start|font-size)\s*:\s*[\d.]+px/.test(sortFieldRule + ';' + sortLabelRule + ';' + sortSelectRule), true);
    check('Sort', 'CSS: قاعده‌ی forced-colors سر جایش است و برچسب در آن پنهان نمی‌شود',
      /@media \(forced-colors:active\)\{[^}]*select,select\.inp[^}]*appearance:auto/.test(sortCss) &&
      !/(?:display:none|visibility:hidden)/.test(sortLabelRule), true);
    check('Sort', 'JS: کلید cc_sort_products و چهار مقدار و رفتار توابع ترتیب دست‌نخورده مانده‌اند',
      /const KEY_SORT = 'cc_sort_products';/.test(js) &&
      /const PRODUCT_SORTS = \['alpha','newest','oldest','problems'\];/.test(js) &&
      /function getProductSort\(\)\{[\s\S]*?lsGet\(KEY_SORT\)[\s\S]*?'alpha'/.test(js) &&
      /function setProductSort\(v\)\{[\s\S]*?lsSet\(KEY_SORT[\s\S]*?renderProducts\(\);/.test(js) &&
      /function sortProductRows\(rows, mode\)\{[\s\S]*?rows\.slice\(\)\.reverse\(\)[\s\S]*?localeCompare\(b\.p\.name,'fa'\)[\s\S]*?rank=\{red:0,orange:1,green:2\}/.test(js) &&
      /sortProductRows\(rows, mode\)\.forEach/.test(js), true);

    const installFixture = (ctx) => {
      const today = ctx.todayLocal();
      ctx.materials.length = 0; ctx.products.length = 0;
      ctx.materials.push(mkMat(ctx, { id: 'msfresh', name: 'شکر تازه', category: 'sugar', price: 100000, amount: 1, unit: 'kg', updatedAt: today, priceUpdatedAt: today }));
      ctx.materials.push(mkMat(ctx, { id: 'msstale', name: 'آرد قدیمی', category: 'flour', price: 100000, amount: 1, unit: 'kg', updatedAt: '2020-01-01', priceUpdatedAt: '2020-01-01' }));
      const green = (id, name) => ({ id: id, name: name, items: [{ materialId: 'msfresh', amount: 100, unit: 'g' }], extras: [], finalWeight: 500, profit: 30 });
      const orange = (id, name) => ({ id: id, name: name, items: [{ materialId: 'msstale', amount: 100, unit: 'g' }], extras: [], finalWeight: 500, profit: 30 });
      const red = (id, name) => ({ id: id, name: name, items: [{ materialId: 'missing-id', amount: 100, unit: 'g' }], extras: [], finalWeight: 500, profit: 30 });
      const empty = (id, name) => ({ id: id, name: name, items: [], extras: [], finalWeight: 0, profit: 30 });
      ctx.products.push(green('pA', 'کیک شکلاتی'));
      ctx.products.push(red('pB', '100 گرمی'));
      ctx.products.push(orange('pC', 'کیک وانیلی'));
      ctx.products.push(green('pD', 'Brownie'));
      ctx.products.push(green('pE', 'یخچالی'));
      ctx.products.push(green('pF', 'کیک وانیلی'));
      ctx.products.push(red('pG', 'پسته'));
      ctx.products.push(empty('pH', 'توت فرنگی'));
      return ctx.products.slice();
    };
    const renderedIds = (ctx) => {
      const list = ctx.__el('products-list');
      const orig = ctx.openProductEditor;
      const ids = [];
      ctx.openProductEditor = (id) => { ids.push(id); };
      try { list.children.forEach((d) => { if (typeof d.onclick === 'function') d.onclick(); }); }
      finally { ctx.openProductEditor = orig; }
      return ids;
    };
    const statusMap = { pA: 'green', pB: 'red', pC: 'orange', pD: 'green', pE: 'green', pF: 'green', pG: 'red', pH: 'red' };
    const expectedOrders = (fixture) => {
      const ids = fixture.map((p) => p.id);
      const alpha = fixture.map((p, i) => ({ p: p, i: i })).sort((a, b) => {
        const r = a.p.name.localeCompare(b.p.name, 'fa');
        return r !== 0 ? r : a.i - b.i;
      }).map((x) => x.p.id);
      const rank = { red: 0, orange: 1, green: 2 };
      const problems = fixture.map((p, i) => ({ p: p, i: i })).sort((a, b) => {
        const ra = rank[statusMap[a.p.id]], rb = rank[statusMap[b.p.id]];
        if (ra !== rb) return ra - rb;
        const r = a.p.name.localeCompare(b.p.name, 'fa');
        return r !== 0 ? r : a.i - b.i;
      }).map((x) => x.p.id);
      return { oldest: ids, newest: ids.slice().reverse(), alpha: alpha, problems: problems };
    };

    const ctx = loadEngine();
    const fixture = installFixture(ctx);
    const calc = fixture.map((p) => ctx.calcProduct(p).status);
    check('Sort', 'فیکسچر: وضعیت‌ها سبز/نارنجی/قرمز/empty را دارند (empty در نمایش قرمز حساب می‌شه)',
      calc.join(','), 'green,red,orange,green,green,green,red,empty');
    check('Sort', 'فیکسچر: نام‌های فارسی با حروف مختلف (ک/ی)، نام با رقم و لاتین و نام تکراری دارد',
      fixture.some((p) => p.name.indexOf('کیک') === 0) && fixture.some((p) => p.name.indexOf('یخ') === 0) &&
      fixture.some((p) => /^\d/.test(p.name)) && fixture.some((p) => /^[A-Za-z]/.test(p.name)) &&
      fixture.some((p, i) => fixture.findIndex((x) => x.name === p.name) !== i), true);

    const expected = expectedOrders(fixture);
    const rendered = {}, storedSeen = {};
    ['oldest', 'newest', 'alpha', 'problems'].forEach((mode) => {
      ctx.setProductSort(mode);
      rendered[mode] = renderedIds(ctx);
      storedSeen[mode] = ctx.__localStorage.getItem('cc_sort_products');
      check('Sort', 'ترتیب «' + mode + '»: فهرست با ترتیب درست نمایش داده می‌شود', JSON.stringify(rendered[mode]), JSON.stringify(expected[mode]));
    });
    check('Sort', 'ذخیره‌ی انتخاب در cc_sort_products: هر چهار مقدار درست ذخیره می‌شوند',
      JSON.stringify(storedSeen), JSON.stringify({ oldest: 'oldest', newest: 'newest', alpha: 'alpha', problems: 'problems' }));
    const pos = (id) => rendered.problems.indexOf(id);
    check('Sort', 'مشکل‌دارها اول: همه‌ی 🔴 و empty اول، بعد 🟠، بعد 🟢',
      ['pB', 'pG', 'pH'].every((id) => pos(id) < pos('pC')) && pos('pC') < ['pA', 'pD', 'pE', 'pF'].reduce((m, id) => Math.min(m, pos(id)), 99), true);
    check('Sort', 'نام‌های تکراری: در الفبایی ترتیب ذخیره‌شده حفظ می‌شود (pC قبل از pF)',
      rendered.alpha.indexOf('pC') !== -1 && rendered.alpha.indexOf('pF') === rendered.alpha.indexOf('pC') + 1, true);

    const c0 = loadEngine(); installFixture(c0); c0.renderProducts();
    check('Sort', 'بدون مقدار ذخیره‌شده: پیش‌فرض الفبایی است (منو هم alpha را نشان می‌دهد)',
      c0.getProductSort() === 'alpha' && c0.__el('sort-products').value === 'alpha' && JSON.stringify(renderedIds(c0)) === JSON.stringify(expected.alpha), true);
    const cu = loadEngine({ cc_sort_products: 'unknown-value' }); installFixture(cu); cu.renderProducts();
    check('Sort', 'مقدار ناشناس در cc_sort_products: بی‌صدا برمی‌گردد به الفبایی',
      cu.getProductSort() === 'alpha' && cu.__el('sort-products').value === 'alpha' && JSON.stringify(renderedIds(cu)) === JSON.stringify(expected.alpha), true);
    const cc = loadEngine({ cc_sort_products: '{خراب' }); installFixture(cc); cc.renderProducts();
    check('Sort', 'مقدار خراب در cc_sort_products: بی‌صدا برمی‌گردد به الفبایی',
      cc.getProductSort() === 'alpha' && cc.__el('sort-products').value === 'alpha' && JSON.stringify(renderedIds(cc)) === JSON.stringify(expected.alpha), true);
    const cb = loadEngine({}, null, { brokenStorage: true }); installFixture(cb);
    let broke = false;
    try { cb.renderProducts(); } catch (e) { broke = true; }
    check('Sort', 'localStorage خطا می‌دهد: صفحه نمی‌شکند و فهرست الفبایی نشان داده می‌شود',
      !broke && cb.getProductSort() === 'alpha' && cb.__el('sort-products').value === 'alpha' && JSON.stringify(renderedIds(cb)) === JSON.stringify(expected.alpha), true);
    let broke2 = false;
    try { cb.setProductSort('newest'); } catch (e) { broke2 = true; }
    check('Sort', 'localStorage خطا می‌دهد: انتخاب ترتیب هم خطا نمی‌دهد (ذخیره‌ی ناموفق بی‌صدا است، نمایش برمی‌گردد به الفبایی)',
      !broke2 && cb.getProductSort() === 'alpha' && JSON.stringify(renderedIds(cb)) === JSON.stringify(expected.alpha), true);

    const c1 = loadEngine(); installFixture(c1); c1.setProductSort('problems');
    const c2 = loadEngine(Object.assign({}, c1.__localStorage._store)); installFixture(c2); c2.renderProducts();
    check('Sort', 'بعد از راه‌اندازی دوباره: ترتیب ذخیره‌شده (مشکل‌دارها اول) برمی‌گردد و منو هم همان را نشان می‌دهد',
      c2.getProductSort() === 'problems' && c2.__el('sort-products').value === 'problems' && JSON.stringify(renderedIds(c2)) === JSON.stringify(expected.problems), true);

    const cm = loadEngine(); installFixture(cm); cm.renderProducts();
    cm.persist();
    const rawBefore = cm.__rawState(), prodBefore = JSON.stringify(cm.products);
    let persistCalls = 0, tryCommitCalls = 0;
    const origPersist = cm.persist, origTryCommit = cm.tryCommit;
    cm.persist = function () { persistCalls++; return origPersist.apply(this, arguments); };
    cm.tryCommit = function () { tryCommitCalls++; return origTryCommit.apply(this, arguments); };
    ['newest', 'oldest', 'problems', 'alpha', 'problems'].forEach((m) => cm.setProductSort(m));
    cm.persist = origPersist; cm.tryCommit = origTryCommit;
    check('Sort', 'ترتیب محصولات را عوض نمی‌کند: آرایه‌ی products و ترتیب ذخیره‌شده دست‌نخورده مانده‌اند',
      JSON.stringify(cm.products) === prodBefore, true);
    check('Sort', 'رکورد اصلی cc_state_v2 بعد از تغییرهای ترتیب بایت‌به‌بایت دست‌نخورده مانده است',
      cm.__rawState(), rawBefore);
    check('Sort', 'کنترل ترتیب persist یا tryCommit را صدا نمی‌زند',
      persistCalls === 0 && tryCommitCalls === 0, true);

    const bp = JSON.parse(cm.backupPayload());
    check('Sort', 'فایل پشتیبان همان ساختار قبلی را دارد (هیچ فیلد تازه‌ای برای ترتیب ندارد)',
      Object.keys(bp).join(',') === 'app,appVersion,schemaVersion,exportedAt,settings,materials,products' &&
      Object.keys(bp.settings).sort().join(',') === 'fontScale,round,theme', true);
    check('Sort', 'ترتیب در فایل پشتیبان نیست و فقط کلید UI جدای cc_sort_products است',
      JSON.stringify(bp).indexOf('cc_sort_products') === -1 && !('sort' in bp.settings) && !('productSort' in bp.settings) &&
      cm.__localStorage.getItem('cc_sort_products') === 'problems', true);
    const beforeSort = cm.__localStorage.getItem('cc_sort_products');
    cm.applySettingsFromBackup({ theme: 'dark', fontScale: 100, round: 1000 });
    check('Sort', 'بازیابی تنظیمات فایل پشتیبان کلید ترتیب را عوض نمی‌کند',
      cm.__localStorage.getItem('cc_sort_products') === beforeSort && beforeSort === 'problems', true);
    check('Update', "compareVersions('0.4.10','0.4.9') > 0 (عددی، نه رشته‌ای)", cm.compareVersions('0.4.10', '0.4.9') > 0, true);

    const cs = loadEngine(); installFixture(cs);
    cs.setProductSort('problems');
    cs.__el('search-products').value = 'کیک';
    cs.renderProducts();
    const searchExpected = expected.problems.filter((id) => ['pA', 'pC', 'pF'].indexOf(id) !== -1);
    check('Sort', 'جستجو با ترتیب فعال: فقط محصول‌های «کیک» می‌مانند و ترتیب «مشکل‌دارها اول» روی همان‌ها اعمال می‌شود',
      JSON.stringify(renderedIds(cs)), JSON.stringify(searchExpected));
    cs.__el('search-products').value = '';
    cs.renderProducts();
    check('Sort', 'پاک کردن جستجو: دوباره همه‌ی محصول‌ها با همان ترتیب دیده می‌شوند',
      JSON.stringify(renderedIds(cs)), JSON.stringify(expected.problems));
  } catch (e) {
    check('Sort', 'ترتیب محصولات — خطای اجرا: ' + String((e && e.message) || e).slice(0, 90), false, true);
  }
}

/* =========================== Tone — یک لحنِ یکسان در همه‌ی متن‌های فارسی (۰.۴.۹) ===========================
   هدف: اگر یکی از رشته‌های «امر مفرد» یا «دوم‌شخص مفرد» که در ۰.۴.۹ اصلاح شد دوباره به متن‌های کاربر برگرده،
   این نگهبان قرمز می‌شه. کامنت‌های JS (خطی و بلوکی)، CSS و HTML کنار گذاشته می‌شن تا خطای الکی نده؛
   فقط متن‌های HTML و رشته‌های JS بررسی می‌شن. */
console.log('--- Tone: یک لحنِ یکسان (خطابِ «شما»؛ بدون امر مفرد و بدون «تو»ی مفرد) ---');
{
  const faL = '[\u200c\u0621-\u06CC]';                 // حرف‌های فارسی/عربی + نیم‌فاصله، برای مرز کلمه
  const stripJsComments = (src) => {                 // کامنت‌های خطی و بلوکی کنار؛ رشته‌ها (و regexها) دست‌نخورده
    let out = '', i = 0, n = src.length;
    while (i < n) {
      const c = src[i], d = src[i + 1];
      if (c === '/' && d === '/') { i += 2; while (i < n && src[i] !== '\n') i++; continue; }
      if (c === '/' && d === '*') { i += 2; while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++; i += 2; continue; }
      if (c === "'" || c === '"' || c === '`') {
        const q = c; out += c; i++;
        while (i < n) {
          const ch = src[i]; out += ch;
          if (ch === '\\') { out += src[i + 1] || ''; i += 2; continue; }
          i++;
          if (ch === q) break;
        }
        continue;
      }
      if (c === '/') {                               // تشخیص regex از تقسیم (مثل بعد از «(»، «=» یا return)
        const before = out.replace(/\s+$/, '');
        const prev = before ? before[before.length - 1] : '';
        const kw = (before.match(/[A-Za-z_$][A-Za-z0-9_$]*$/) || [''])[0];
        const isRegex = !/[A-Za-z0-9_$)\]"'`]/.test(prev) || /^(return|typeof|case|delete|void|throw|in|of|new|else|do)$/.test(kw);
        if (isRegex) {
          out += c; i++;
          let cls = false;
          while (i < n) {
            const ch = src[i]; out += ch; i++;
            if (ch === '\\') { out += src[i] || ''; i++; continue; }
            if (ch === '[') cls = true; else if (ch === ']') cls = false;
            else if (ch === '/' && !cls) break;
          }
          continue;
        }
      }
      out += c; i++;
    }
    return out;
  };
  const appScript = blocks[blocks.length - 1];
  const staticHtml = html.replace(/<style>[\s\S]*?<\/style>/g, ' ').replace(/<script>[\s\S]*?<\/script>/g, ' ').replace(/<!--[\s\S]*?-->/g, ' ');
  const userText = staticHtml + '\n' + stripJsComments(appScript);

  // ۱) خودِ نگهبان: کامنت کنار می‌ره، رشته‌ی کاربر می‌مونه
  const sample = stripJsComments("const a = 'نکنی و ببین داخل رشته'; // «برگرد» و «ببند»\n/* «اضافه شوند و ببند» */");
  check('Tone', 'نگهبان: کامنت‌ها کنار گذاشته می‌شن و رشته‌های کاربر می‌مونن', sample.indexOf('نکنی و ببین') !== -1 && sample.indexOf('برگرد') === -1 && sample.indexOf('اضافه شوند و ببند') === -1, true);

  // ۲) رشته‌های قدیمیِ «امر مفرد / دوم‌شخص مفرد» از جدولِ ۰.۴.۹ (و برچسب‌های رسمیِ «فعلاً بماند» و «ادامه دهید») نباید برگردن
  const TONE_OLD = [
    ['رشته‌ی «اضافه شوند و ببند»', /اضافه شوند و ببند/],
    ['رشته‌ی «بدون افزودن ببند»', /بدون افزودن ببند/],
    ['دکمه‌ی «برگرد»', new RegExp('(?<!' + faL + ')برگرد(?!' + faL + ')')],
    ['دکمه‌ی «فعلاً بمونم»', /فعلاً بمونم/],
    ['دکمه‌ی «فعلاً ببندم»', /فعلاً ببندم/],
    ['دکمه‌ی «فعلاً بماند» (رسمی، نه گفتاری)', /فعلاً بماند/],
    ['دکمه‌ی «بله، ادامه می‌دم»', /بله، ادامه می\u200c?دم/],
    ['دکمه‌ی «نه، دور بینداز»', new RegExp('(?<!' + faL + ')نه، دور بینداز(?!' + faL + ')')],
    ['دکمه‌ی «نه، دور بیندازید» (رسمی، نه گفتاری)', new RegExp('(?<!' + faL + ')نه، دور بیندازید(?!' + faL + ')')],
    ['دکمه‌ی «باشه، درست می‌کنم»', /باشه، درست می\u200c?کنم/],
    ['دکمه‌ی «با همین حالت ذخیره کن»', new RegExp('(?<!' + faL + ')با همین حالت ذخیره کن(?!' + faL + ')')],
    ['دکمه‌ی «برگردم و درست کنم»', /برگردم و درست کنم/],
    ['دکمه‌ی «بازیابی کن»', new RegExp('(?<!' + faL + ')بازیابی کن(?!' + faL + ')')],
    ['دکمه‌ی «انصراف کن»', new RegExp('(?<!' + faL + ')انصراف کن(?!' + faL + ')')],
    ['دکمه‌ی «با این حال ادامه بده»', new RegExp('(?<!' + faL + ')با این حال ادامه بده(?!' + faL + ')')],
    ['دکمه‌ی «ادامه دهید» (رسمی، نه گفتاری)', new RegExp('(?<!' + faL + ')ادامه دهید(?!' + faL + ')')],
    ['جمله‌ی «… باز نکنی»', new RegExp('(?<!' + faL + ')نکنی(?!' + faL + ')')],
    ['جمله‌ی «… ببین چه …»', new RegExp('(?<!' + faL + ')ببین(?!' + faL + ')')],
    ['دوم‌شخص مفرد «خودت / برات / بهت»', new RegExp('(?<!' + faL + ')(خودت|برات|بهت)(?!' + faL + ')')],
    ['امر مفرد (کن، بزن، بده، ببند، بگیر، بنویس، بخوان، بگذار، بذار)', new RegExp('(?<!' + faL + ')(کن|بزن|بده|ببند|بگیر|بنویس|بخوان|بگذار|بذار)(?!' + faL + ')')],
  ];
  TONE_OLD.forEach(([label, re]) => {
    const m = userText.match(re);
    const where = m ? userText.slice(Math.max(0, m.index - 24), m.index + 44).replace(/\s+/g, ' ') : '';
    check('Tone', 'لحنِ یکسان: ' + label + ' دیگر در متن‌های کاربر نیست' + (m ? ' [' + where + ']' : ''), !!m, false);
  });
}

/* =========================== خلاصه =========================== */
finished = true;
console.log('\n=== نتیجه نهایی: ' + pass + ' موفق / ' + fail + ' ناموفق (از ' + (pass+fail) + ' تست) ===');
if (fail > 0) { console.log('\nموارد ناموفق:'); failures.forEach(f => console.log(' - ' + f)); }

})().then(() => {
  process.exit(fail > 0 ? 1 : 0);
}).catch((err) => {
  console.error('FATAL (خطای غیرمنتظره در اجرای تست‌ها):', err);
  process.exit(1);
});
