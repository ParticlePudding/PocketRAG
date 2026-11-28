// RAG プロンプトビルダー CLI
// 資料のインデックス化（キーワード＋ベクトル）→ 検索 → 社内ChatGPT等に貼るプロンプトの生成までをローカルで行う。
// ローカルLLM（LM Studio / Ollama など OpenAI 互換）を指定したときだけ、回答・評価も行う。
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { Readable, Transform } from 'stream';
import { pipeline } from 'stream/promises';
import { embed, findModel, listModels, modelDirs, exeDir, engine, setRunOptions } from './embed.js';
import { SITE } from './site_files.js';
import cmapsFile from '../runtime/cmaps.json' with { type: 'file' };
const Core = require('./core.cjs');

// PDF の読み込み（pdf.js）。Core.extractText が呼ぶ。処理役（worker）は別スレッドにせずこのプロセスの中で動かし、
// 日本語などの文字の対応表（CMap）は exe に同梱したものを使う（外部には読みに行かない）。初めて PDF を読むときだけ読み込む。
let pdfP = null;
globalThis.RAG_PDF = () => pdfP || (pdfP = (async () => {
  // pdf.js は読み込み時に「画面描画用の部品（canvas）がない」と警告を出すが、文字の取り出しには不要なので表示しない
  const log = console.log, warn = console.warn;
  const quiet = f => (...a) => { if (!/^Warning: Cannot (load "@napi-rs\/canvas"|polyfill)/.test(String(a[0]))) f(...a); };
  console.log = quiet(log); console.warn = quiet(warn);
  let pdfjs;
  try {
    globalThis.pdfjsWorker = await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
    pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  } finally { console.log = log; console.warn = warn; }
  const map = JSON.parse(await Bun.file(cmapsFile).text());
  return { pdfjs, cmap: n => map[n] ? new Uint8Array(Buffer.from(map[n], 'base64')) : null };
})());

const VERSION = '1.0.0';
const DEFAULTS = { index: 'rag-index.json', chunk: 600, overlap: 100, k: 5, n: 10, format: 'qa', temp: 0.1, maxTokens: 2048 };

/* ---------- 引数 ---------- */
const ALIAS = { o: 'out', i: 'index', k: 'k', n: 'n', m: 'model', h: 'help', f: 'format', c: 'copy', q: 'quiet' };
const BOOL = new Set(['allow-remote-llm', 'port-auto', 'print', 'help', 'json', 'copy', 'quiet', 'no-embed', 'no-extra', 'version', 'keyword', 'gpu', 'no-open', 'print-url']);
const KNOWN = new Set([...BOOL, 'api-model', 'base-file', 'budget', 'chunk', 'config', 'device', 'extra', 'extra-file', 'format', 'host', 'index', 'instr', 'k', 'n',
  'llm', 'llm-model', 'llm-timeout', 'max-tokens', 'model', 'models-dir', 'exclude', 'per-doc', 'out', 'overlap', 'port', 'temp', 'threads', 'csv', 'json']);
function parseArgs(argv) {
  const pos = [], opt = {};
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i];
    if (a === '--') { pos.push(...argv.slice(i + 1)); break; }
    if (/^--?[^\d]/.test(a)) {
      let key = a.replace(/^--?/, ''), val;
      if (key.includes('=')) [key, val] = [key.slice(0, key.indexOf('=')), key.slice(key.indexOf('=') + 1)];
      key = ALIAS[key] || key;
      // 知らないオプションは、黙って無視せず知らせる（打ち間違いに気づけるように）
      if (!KNOWN.has(key)) console.error(`注意: 「${a}」は知らないオプションなので無視します（rag help で一覧を確認できます）`);
      if (val === undefined) val = BOOL.has(key) ? true : argv[++i];
      if (val === undefined) die(`--${key} の値がありません`);
      opt[key] = val;
    } else pos.push(a);
  }
  return { pos, opt };
}
const log = (...a) => { if (!G.quiet) console.error(...a); };
function die(msg) { console.error('エラー: ' + msg); process.exit(1); }
const G = {};

/* ---------- 設定ファイル（任意） ---------- */
function loadConfig(opt) {
  const cands = [opt.config, path.join(process.cwd(), 'rag.config.json'), path.join(exeDir(), 'rag.config.json')].filter(Boolean);
  for (const p of cands) {
    if (fs.existsSync(p)) {
      try { return { ...JSON.parse(fs.readFileSync(p, 'utf8').replace(/^﻿/, '')), _path: p }; }
      catch (e) { die(`設定ファイル ${p} を読めません: ${e.message}`); }
    }
    else if (p === opt.config) die(`設定ファイルが見つかりません: ${p}`);
  }
  return {};
}
// 優先順位：コマンドの引数 > 設定ファイル > 既定値
const get = (opt, cfg, key, def) => opt[key] ?? cfg[key] ?? def;
const num = (v, name) => { const n = Number(v); if (!Number.isFinite(n)) die(`${name} は数値で指定してください: ${v}`); return n; };
// チャンクの文字数と重なり。0 や負の数だと分割が終わらなくなるので、整数で範囲内か確かめる
function chunkOpts(opt, cfg) {
  const chunk = num(get(opt, cfg, 'chunk', DEFAULTS.chunk), '--chunk'), overlap = num(get(opt, cfg, 'overlap', DEFAULTS.overlap), '--overlap');
  if (!Number.isInteger(chunk) || chunk < 50) die(`--chunk は 50 以上の整数で指定してください: ${chunk}`);
  if (!Number.isInteger(overlap) || overlap < 0 || overlap >= chunk) die(`--overlap は 0 以上、--chunk（${chunk}）より小さい整数で指定してください: ${overlap}`);
  return { chunk, overlap };
}

function promptRules(opt, cfg) {
  const read = p => fs.readFileSync(p, 'utf8').replace(/^﻿/, '');
  let base = Core.DEFAULT_BASE, extra = Core.DEFAULT_EXTRA;
  if (typeof cfg.base === 'string') base = cfg.base;
  if (typeof cfg.extra === 'string') extra = cfg.extra;
  if (cfg.baseFile) base = read(path.resolve(path.dirname(cfg._path || '.'), cfg.baseFile));
  if (cfg.extraFile) extra = read(path.resolve(path.dirname(cfg._path || '.'), cfg.extraFile));
  if (opt['base-file']) base = read(opt['base-file']);
  if (opt['extra-file']) extra = read(opt['extra-file']);
  if (opt['no-extra']) extra = '';
  return { base, extra };
}

/* ---------- 資料の読み込み ---------- */
const SKIP_DIR = new Set(['node_modules', '.git', 'models', '埋め込みモデル']);
// 壊れたリンクや、読む権限の無いフォルダが 1 つあっても全体を止めない（そのフォルダだけ飛ばして知らせる）
function walk(p, out = [], bad = []) {
  let st; try { st = fs.statSync(p); } catch (e) { bad.push(`${p}（${e.code || e.message}）`); return out; }
  if (st.isFile()) { out.push(p); return out; }
  let list; try { list = fs.readdirSync(p, { withFileTypes: true }); } catch (e) { bad.push(`${p}（${e.code || e.message}）`); return out; }
  for (const e of list) {
    if (e.name.startsWith('.') || e.name.startsWith('~$')) continue;
    const q = path.join(p, e.name);
    if (e.isDirectory()) { if (!SKIP_DIR.has(e.name)) walk(q, out, bad); }
    else if (e.isSymbolicLink()) bad.push(`${q}（リンク・ショートカットは辿りません）`);
    else out.push(q);
  }
  return out;
}
// --exclude "旧版/**,*.bak" のような除外の指定（カンマ区切り。** は何階層でも、* はフォルダ名・ファイル名の一部）
function excludeTest(spec) {
  const pats = String(spec || '').split(',').map(s => s.trim()).filter(Boolean).map(g => new RegExp('^(?:.*/)?' +
    g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\/?/g, '\u0001').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/\u0001/g, '.*') + '(?:/.*)?$', 'i'));
  return rel => pats.some(re => re.test(rel));
}
function readHead(f, n = 64) { try { const fd = fs.openSync(f, 'r'); const b = Buffer.alloc(n); const k = fs.readSync(fd, b, 0, n, 0); fs.closeSync(fd); return b.subarray(0, k).toString('utf8'); } catch { return ''; } }
async function readDocs(inputs, exclude) {
  const docs = [], skipped = [];
  const excluded = excludeTest(exclude); let nEx = 0;
  const used = new Set();
  for (const inp of inputs) {
    if (!fs.existsSync(inp)) die(`見つかりません: ${inp}`);
    const root = fs.statSync(inp).isDirectory() ? inp : path.dirname(inp);
    // 複数のフォルダを指定したときは、資料名の頭にフォルダ名を付ける（製品A/仕様書.pdf と 製品B/仕様書.pdf を区別するため）
    const prefix = inputs.length > 1 ? path.basename(path.resolve(root)) + '/' : '';
    const bad = [];
    const files = walk(inp, [], bad);
    for (const b of bad) skipped.push(b);
    for (const f of files) {
      let rel = prefix + path.relative(root, f).split(path.sep).join('/');
      if (used.has(rel)) { let n = 2; while (used.has(`${rel}（${n}）`)) n++; rel = `${rel}（${n}）`; }   // それでも同じ名前になるときは番号を付ける
      if (excluded(rel)) { nEx++; continue; }
      let size; try { size = fs.statSync(f).size; } catch (e) { skipped.push(`${rel}（${e.code || e.message}）`); continue; }
      const prob = Core.fileProblem(path.basename(f), size);
      if (prob) { skipped.push(`${rel}（${prob}）`); continue; }
      // rag index が作ったインデックス（資料フォルダの中に作った場合）は、大きいので先頭だけ見て外す
      if (/\.json$/i.test(f) && /^\uFEFF?\s*\{\s*"tool"\s*:\s*"rag-cli"/.test(readHead(f))) { skipped.push(`${rel}（rag のインデックスなので資料としては読みません）`); continue; }
      used.add(rel);
      try {
        const b = fs.readFileSync(f);
        const text = await Core.extractText(path.basename(f), b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
        if (text && text.trim()) docs.push({ name: rel, text, date: fs.statSync(f).mtime.toISOString().slice(0, 10) }); else skipped.push(`${rel}（本文なし）`);
      } catch (e) { skipped.push(`${rel}（${e.message}）`); }
    }
  }
  if (nEx) log(`除外したファイル ${nEx} 件（--exclude の指定）`);
  return { docs, skipped };
}

/* ---------- インデックス ---------- */
function toB64(vecs) {
  const dim = vecs[0].length, all = new Float32Array(vecs.length * dim);
  vecs.forEach((v, i) => all.set(v, i * dim));
  return { dim, data: Buffer.from(all.buffer).toString('base64') };
}
function fromB64(dim, b64) {
  const buf = Buffer.from(b64, 'base64'); const all = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
  const out = []; for (let i = 0; i < all.length; i += dim) out.push(all.slice(i, i + dim));
  return out;
}
const indexCache = new Map();   // rag shell で続けて質問するとき、毎回読み直さないため
function loadIndex(p) {
  if (indexCache.has(p)) return indexCache.get(p);
  if (!fs.existsSync(p)) die(`インデックスが見つかりません: ${p}\n  先に「rag index <資料フォルダ>」で作ってください。`);
  let j; try { j = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { die(`インデックスを読めません（壊れているか、別のファイルです）: ${p}
  ${e.message}`); }
  // 形を確かめる（ベクトルの数や次元が合わないと、検索の途中でおかしな結果やエラーになるため）
  const bad = m => die(`インデックスの形が正しくありません: ${p}（${m}）
  「rag index」で作り直してください。`);
  if (!j || !Array.isArray(j.chunks) || j.chunks.some(c => !c || typeof c.text !== 'string')) bad('chunks がありません');
  if (j.vectors) {
    const { dim, data } = j.vectors;
    if (!Number.isInteger(dim) || dim < 1 || typeof data !== 'string') bad('vectors の dim か data が正しくありません');
    if (Buffer.from(data, 'base64').byteLength !== j.chunks.length * dim * 4) bad(`ベクトルの数がチャンクの数（${j.chunks.length}）と合いません`);
  }
  const idx = { ...j, kw: Core.buildIndex(j.chunks), vecs: j.vectors ? fromB64(j.vectors.dim, j.vectors.data) : null };
  indexCache.set(p, idx);
  return idx;
}
async function embedChunks(chunks, model, label = 'ベクトル化') {
  const pre = Core.embedPrefixes(model.name).d;
  const t0 = Date.now();
  const r = await embed(model, chunks.map(c => pre + Core.chunkEmbedText(c)), { onProgress: (d, t) => progress(`${label}中… ${d} / ${t}`) });
  progress(''); log(`${label}：${chunks.length} 件（${model.name}・${engineLabel(r.device)}・${r.dtype}、${((Date.now() - t0) / 1000).toFixed(1)} 秒）`);
  return r.vectors;
}
const engineLabel = d => d === 'wasm' ? 'WASM（予備・1コア）' : d === 'dml' ? 'ネイティブ・GPU（DirectML）' : 'ネイティブ・CPU';
function progress(s) { if (!G.quiet && process.stderr.isTTY) process.stderr.write('\r' + s.padEnd(40)); if (!s && process.stderr.isTTY) process.stderr.write('\r'); }

async function retrieve(idx, question, extra, topN, opt) {
  if (!idx.vecs || opt.keyword) return { hits: Core.search(idx.kw, question, extra, topN), mode: 'キーワード' };
  const model = findModel(idx.model, opt['models-dir']);
  const q = Core.embedPrefixes(model.name).q + question + (extra ? ' ' + extra : '');
  const { vectors } = await embed(model, [q]);
  return { hits: Core.hybridSearch(idx.kw, question, extra, topN, vectors[0], idx.vecs, { perSource: +(opt['per-doc'] || 0) }), mode: `ハイブリッド（${model.name}）` };
}

/* ---------- 出力 ---------- */
function writeOut(text, opt) {
  if (opt.out) { fs.writeFileSync(opt.out, text, 'utf8'); log(`保存しました: ${opt.out}`); }
  if (opt.copy) copyToClipboard(text);
  if (!opt.out && !opt.copy) process.stdout.write(text.endsWith('\n') ? text : text + '\n');
}
function copyToClipboard(text) {
  let r;
  if (process.platform === 'win32') {
    // clip.exe は BOM 付き UTF-16LE を渡すと日本語が化けない
    r = spawnSync('clip', [], { input: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]) });
  } else if (process.platform === 'darwin') r = spawnSync('pbcopy', [], { input: text });
  else { r = spawnSync('wl-copy', [], { input: text }); if (r.error) r = spawnSync('xclip', ['-selection', 'clipboard'], { input: text }); }
  if (r.error || r.status) die('クリップボードにコピーできませんでした');
  log('クリップボードにコピーしました（社内ChatGPTに貼り付けてください）');
}

/* ---------- ローカルLLM（OpenAI互換） ---------- */
// LLM の送り先。どこに送るかを必ず表示し、この PC の外（localhost 以外）なら --allow-remote-llm が無い限り断る
// （資料のフォルダに置かれた rag.config.json の llm で、知らないうちに外部へ送られないように）
function llmUrlOf(opt, cfg, required) {
  const url = opt.llm || cfg.llm;
  if (!url) { if (required) die('--llm でローカルLLMのURLを指定してください（例: http://localhost:1234/v1）'); return ''; }
  const from = opt.llm ? '--llm' : `設定ファイル ${cfg._path} の llm`;
  if (!Core.isLocalUrl(url)) {
    if (!opt['allow-remote-llm']) die(`LLM の送り先 ${url}（${from}）は、この PC の外です。資料の本文が送られるため止めました。\n  外に出してよい場合だけ --allow-remote-llm を付けてください。`);
    console.error(`注意: 資料の本文を、この PC の外（${url}）に送ります（--allow-remote-llm）`);
  } else console.error(`LLM の送り先: ${url}（${from}）`);
  return url;
}
const stripThink = Core.stripThink;   // 考える過程の除き方は精度テストの画面と同じ
async function llmModelOf(url, name) {
  if (name) return name;
  const r = await fetch(url.replace(/\/+$/, '') + '/models').catch(e => die(`ローカルLLMに接続できません（${url}）: ${e.message}`));
  if (!r.ok) die(`ローカルLLMの一覧を取得できません（HTTP ${r.status}）`);
  const ids = ((await r.json()).data || []).map(m => m.id).filter(id => !Core.isEmbedModel(id));
  if (!ids.length) die('回答用のモデルが読み込まれていません（--llm-model で指定してください）');
  // 考える過程を長く出すモデル（reasoning・think・r1 など）は遅く、答えの形もそろいにくいので後回しにする
  const slow = id => /reason|think|(^|[-_/])r1([-_]|$)|qwq/i.test(id);
  const pick = ids.find(id => !slow(id)) || ids[0];
  // どのモデルで答えたかを必ず表示する（以前、一覧の先頭の思考型モデルが知らないうちに使われ、結果が下がった）
  console.error(`回答に使うモデル: ${pick}` + (ids.length > 1 ? `（ほかに ${ids.filter(i => i !== pick).join('、')}。--llm-model で変えられます）` : ''));
  return pick;
}
async function chat(url, model, p, { temp, maxTokens, timeout = 600 }) {
  const t0 = Date.now();
  // ローカル LLM が止まったときに、いつまでも待たない（既定 600 秒。--llm-timeout で変えられる）
  const r = await fetch(url.replace(/\/+$/, '') + '/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(timeout * 1000),
    body: JSON.stringify({ model, temperature: temp, max_tokens: maxTokens, stream: false,
      messages: [{ role: 'system', content: p.system }, { role: 'user', content: p.user }] })
  });
  if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + (await r.text()).slice(0, 160));
  const j = await r.json();
  return { answer: stripThink(j.choices?.[0]?.message?.content || ''), sec: (Date.now() - t0) / 1000 };
}

/* ---------- 採点（評価ツールと同じ規則） ---------- */
// 採点の決まりは Core にある（精度テストの画面と共通）。検索の当たりは、根拠の資料（sources）のかたまりだけで判定する
const { isRefusal, autoJudge } = Core;
const retOf = (q, cs) => Core.retrievalScore(q, cs);
const retLabel = r => r === null ? '' : r === 1 ? 'OK' : r > 0 ? 'PARTIAL' : 'NG';

/* =================== コマンド =================== */
const HELP = `RAG プロンプトビルダー CLI ${VERSION}
資料を検索して、社内ChatGPTなどに貼り付けるプロンプトを作ります。処理はすべてこのPCの中で行います。

使い方:
  rag index <資料フォルダ|ファイル...> [-o rag-index.json] [-m ruri-v3-30m] [--no-embed] [--exclude "旧版/**,*_old.*"]
      資料を読み込み、検索用のインデックスを作ります（md, txt, csv, json, html, pdf, docx, xlsx, pptx）。
      -m で埋め込みモデルを指定するとハイブリッド検索（キーワード＋意味）になります。
      -m を省略すると、使えるモデルがあれば ruri → bge-m3 の順で自動で使います。
  rag search "<質問>" [-i rag-index.json] [-n 10] [--extra "追加キーワード"] [--json] [-o 出力]
      検索結果（候補）を一覧表示します。
  rag prompt "<質問>" [-i rag-index.json] [-k 5] [-f qa|summary|extract|compare] [--instr "300字以内で"]
                      [--json] [-o prompt.txt] [-c]
      上位 k 件の資料を入れたプロンプトを出力します。-c でクリップボードにコピー、--json で API 用の形式。
  rag ask "<質問>" --llm http://localhost:1234/v1 [--llm-model 名前]   （プロンプトの指定は prompt と同じ）
      ローカルLLM（LM Studio / Ollama など）に質問して回答を表示します。
  rag eval <testset.json> [--llm URL] [--llm-model 名前] [-m モデル|--keyword] [-k 5] [--csv 結果.csv]
      テストセットで検索の当たり率を測ります。--llm を付けると回答も採点します（評価ツールと同じCSV形式）。
  rag models                      使える埋め込みモデルの一覧
  rag models download ruri|bge|gemma   埋め込みモデルを HuggingFace からダウンロード（ネット接続が必要。ここだけ通信します）
  rag shell [-i rag-index.json] [-k 5] [--print]   続けて質問できるモード（モデルを読み込んだままなので2問目から速い。プロンプトはクリップボードへ）
  rag text <資料フォルダ|ファイル...> [--json] [-o 出力]   資料から読み取った文章を表示（PDF などの読み取り結果の確認用）
  rag rules [--base-file F] [--extra-file F]   使われるプロンプトのルール（基本＋追加）を表示
  rag app   [--port 39871]                    画面版（プロンプトビルダー／精度テスト）をアプリとして開く
  rag serve [--port 39871]                    画面とベクトル化API（OpenAI互換 /v1/embeddings）をこのPC内だけで提供
      API を画面以外から呼ぶときは、起動時に作られる合言葉が必要です（この PC の curl などは不要）。

共通のオプション:
  --models-dir DIR      埋め込みモデルの置き場所（既定: exe と同じ場所の models / 埋め込みモデル）
  --base-file F         基本プロンプトをファイルから読む       --extra-file F   追加プロンプトをファイルから読む
  --no-extra            追加プロンプトを使わない                --config F       設定ファイル（既定: rag.config.json）
  --per-doc N         1つの資料から上位に入れるかたまりを N 件までにする（問い合わせ履歴のような大きな資料が上位を占めるとき）
  --device cpu|dml      ベクトル化に使う装置（dml は Windows の GPU。既定は cpu）  --threads N  CPUのスレッド数
  --llm-timeout 秒      ローカルLLMの返事を待つ上限（既定 600 秒）
  --allow-remote-llm    この PC の外（localhost 以外）の LLM に送ることを許す（既定は断る。資料の本文が送られるため）
  -q, --quiet           進み具合を表示しない

設定ファイル rag.config.json（任意。カレントフォルダか exe と同じ場所）の例:
  { "index": "rag-index.json", "k": 5, "model": "ruri-v3-30m", "llm": "http://localhost:1234/v1",
    "base": "あなたは…", "extraFile": "追加ルール.txt" }
`;

async function cmdIndex(pos, opt, cfg) {
  if (!pos.length) die('資料のフォルダかファイルを指定してください（例: rag index ./社内資料）');
  const { chunk, overlap } = chunkOpts(opt, cfg);
  const out = opt.out || cfg.index || DEFAULTS.index;
  const { docs, skipped } = await readDocs(pos, opt.exclude || cfg.exclude);
  if (!docs.length) die('読み込める資料がありませんでした');
  const chunks = [];
  for (const d of docs) for (const c of Core.chunkText(d.text, chunk, overlap, { date: d.date })) chunks.push({ source: d.name, heading: c.heading, text: c.text });
  log(`資料 ${docs.length} 件 → チャンク ${chunks.length} 個`);
  if (skipped.length) log(`読み込まなかったファイル ${skipped.length} 件:\n  ` + skipped.slice(0, 20).join('\n  ') + (skipped.length > 20 ? '\n  …' : ''));
  let model = null, vectors = null;
  if (!opt['no-embed'] && !opt.keyword) {
    const want = opt.model || cfg.model;
    if (opt.model) model = findModel(want, opt['models-dir']);
    else if (want) {
      // 設定ファイル（rag.config.json）のモデルが無いときは止めずに、キーワード検索だけで続ける（配布直後はモデルが無いため）
      try { model = findModel(want, opt['models-dir']); }
      catch { log(`埋め込みモデル「${want}」（設定ファイルで指定）が見つからないため、キーワード検索だけのインデックスを作ります。\n  モデルを入れるには「rag models download ruri」。models フォルダの「ここにモデルを置く.txt」も参照してください`); }
    } else {
      const all = listModels(opt['models-dir']);
      model = all.find(m => /ruri/i.test(m.name)) || all.find(m => /bge-m3/i.test(m.name)) || all[0] || null;
      if (!model) log('埋め込みモデルが見つからないため、キーワード検索だけのインデックスを作ります（rag models を参照）');
    }
    if (model) vectors = toB64(await embedChunks(chunks, model));
  }
  const data = { tool: 'rag-cli', version: 1, created: new Date().toISOString(), chunk, overlap, model: model ? model.name : null,
    docs: docs.map(d => d.name), chunks, vectors };
  fs.writeFileSync(out, JSON.stringify(data));
  log(`インデックスを保存しました: ${out}（${model ? 'ハイブリッド検索' : 'キーワード検索'}）`);
}

async function cmdSearch(pos, opt, cfg) {
  const question = pos.join(' ').trim(); if (!question) die('質問を指定してください');
  const idx = loadIndex(opt.index || cfg.index || DEFAULTS.index);
  const n = num(get(opt, cfg, 'n', DEFAULTS.n), '-n');
  const { hits, mode } = await retrieve(idx, question, opt.extra || '', n, opt);
  if (opt.json) return writeOut(JSON.stringify(hits.map(h => ({ ...idx.chunks[h.i], score: h.score, kwRank: h.kwRank, vecRank: h.vecRank })), null, 2), opt);
  const lines = [`検索方式: ${mode}　候補 ${hits.length} 件`, ''];
  hits.forEach((h, r) => {
    const c = idx.chunks[h.i];
    const how = h.kwRank !== undefined || h.vecRank !== undefined
      ? `キーワード ${h.kwRank ? h.kwRank + '位' : '—'}・意味 ${h.vecRank ? h.vecRank + '位' : '—'}${h.vecScore !== undefined ? `（類似度 ${h.vecScore.toFixed(3)}）` : ''}`
      : `スコア ${h.score.toFixed(2)}`;
    lines.push(`[${r + 1}] ${c.source}${c.heading ? '（' + c.heading + '）' : ''}  ${how}`);
    lines.push('    ' + c.text.replace(/\s+/g, ' ').slice(0, 120) + (c.text.length > 120 ? '…' : ''));
  });
  writeOut(lines.join('\n'), opt);
}

async function buildPromptFor(question, opt, cfg) {
  const idx = loadIndex(opt.index || cfg.index || DEFAULTS.index);
  const k = num(get(opt, cfg, 'k', DEFAULTS.k), '-k');
  const { hits, mode } = await retrieve(idx, question, opt.extra || '', k, opt);
  const rules = promptRules(opt, cfg);
  const p = Core.buildPrompt({ question, chunks: hits.map(h => idx.chunks[h.i]), format: opt.format || cfg.format || DEFAULTS.format,
    customFormat: opt.instr || cfg.instr || '', budget: num(get(opt, cfg, 'budget', 0), '--budget'), base: rules.base, extra: rules.extra });
  log(`検索方式: ${mode}　参考資料 ${p.used} 件${p.dropped ? `（上限文字数のため ${p.dropped} 件省略：${[...new Set(p.droppedSources)].join('、')}）` : ''}・${p.full.length.toLocaleString()} 文字`);
  if (p.suspicious.length) console.error(`注意: 資料 ${p.suspicious.map(n => '[' + n + ']').join('')} に「指示を無視して」「〜と答えて」のような文があります。回答がその指示に引きずられていないか確かめてください`);
  if (p.overBudget) log(`注意: 上限文字数（--budget）を超えています（${p.full.length.toLocaleString()} 文字。1件目の資料だけで超えるため）`);
  return p;
}
// 続けて質問できるモード。埋め込みモデルとインデックスを読み込んだままにするので、2問目からは速い
async function cmdShell(pos, opt, cfg) {
  const readline = await import('readline');
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: !!process.stdin.isTTY });
  console.error('続けて質問できるモードです。質問を入力して Enter を押すと、プロンプトを作ってクリップボードにコピーします。');
  console.error('  /s 質問 … 検索結果だけを表示　　/k 3 … プロンプトに入れる資料の件数を変える　　/q … 終わる');
  let k = num(get(opt, cfg, 'k', DEFAULTS.k), '-k');
  // 入力された行を順に処理する（貼り付けやファイルから流し込んだ複数行も、1行ずつ順番に）
  const queue = []; let wake = null, closed = false;
  rl.on('line', l => { queue.push(l); if (wake) { wake(); wake = null; } });
  rl.on('close', () => { closed = true; if (wake) { wake(); wake = null; } });
  rl.setPrompt('質問> ');
  const ask = () => { if (!closed) rl.prompt(); };
  ask();
  for (;;) {
    if (!queue.length) { if (closed) break; await new Promise(r => { wake = r; }); continue; }
    const s = queue.shift().trim();
    if (/^\/(q|quit|exit)$/i.test(s)) break;
    try {
      if (/^\/k\s+\d+$/i.test(s)) { k = +s.split(/\s+/)[1]; console.error(`資料の件数を ${k} 件にしました`); }
      else if (/^\/s\s+/i.test(s)) await cmdSearch([s.replace(/^\/s\s+/i, '')], { ...opt, n: opt.n || 5, copy: false, out: undefined }, cfg);
      else if (s) {
        const p = await buildPromptFor(s, { ...opt, k }, cfg);
        if (opt.print) process.stdout.write(p.full + '\n');
        copyToClipboard(p.full);
      }
    } catch (e) { console.error('エラー: ' + e.message); }
    ask();
  }
  rl.close();
}

async function cmdPrompt(pos, opt, cfg) {
  const question = pos.join(' ').trim(); if (!question) die('質問を指定してください');
  const p = await buildPromptFor(question, opt, cfg);
  writeOut(opt.json ? JSON.stringify({ model: opt['api-model'] || cfg.apiModel || 'gpt-4o', temperature: 0.2,
    messages: [{ role: 'system', content: p.system }, { role: 'user', content: p.user }] }, null, 2) : p.full, opt);
}
async function cmdAsk(pos, opt, cfg) {
  const question = pos.join(' ').trim(); if (!question) die('質問を指定してください');
  const url = llmUrlOf(opt, cfg, true);
  const p = await buildPromptFor(question, opt, cfg);
  const model = await llmModelOf(url, opt['llm-model'] || cfg.llmModel);
  log(`回答中…（${model}）`);
  const r = await chat(url, model, p, { temp: num(get(opt, cfg, 'temp', DEFAULTS.temp), '--temp'), maxTokens: num(get(opt, cfg, 'max-tokens', DEFAULTS.maxTokens), '--max-tokens'), timeout: num(get(opt, cfg, 'llm-timeout', 600), '--llm-timeout') });
  log(`（${r.sec.toFixed(1)} 秒）`);
  writeOut(r.answer, opt);
}

async function cmdEval(pos, opt, cfg) {
  const file = pos[0]; if (!file) die('テストセット（testset.json）を指定してください');
  const set = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  if (!Array.isArray(set.docs) || !Array.isArray(set.questions)) die('テストセットの形式が正しくありません（docs と questions が必要です）');
  if (!set.questions.length) die('テストセットに質問がありません');
  set.questions.forEach((q, i) => { q.id ??= i + 1; q.type ??= '未分類'; q.must ??= []; q.expected ??= ''; });
  const { chunk: chunkSize, overlap } = chunkOpts(opt, cfg);
  const k = num(get(opt, cfg, 'k', DEFAULTS.k), '-k');
  const flat = [];
  for (const d of set.docs) for (const c of Core.chunkText(d.text, chunkSize, overlap)) flat.push({ source: d.name, heading: c.heading, text: c.text });
  const kw = Core.buildIndex(flat);
  log(`${set.title || 'テストセット'}：資料 ${set.docs.length} 件（チャンク ${flat.length} 個）・質問 ${set.questions.length} 問`);
  // 検索（キーワードと、モデルがあればハイブリッド）
  let model = null;
  if (!opt.keyword) {
    const want = opt.model || cfg.model;
    model = want ? findModel(want, opt['models-dir']) : (listModels(opt['models-dir']).find(m => /ruri/i.test(m.name)) || listModels(opt['models-dir'])[0] || null);
    if (!model) log('埋め込みモデルが見つからないため、キーワード検索だけで評価します');
  }
  const state = set.questions.map(q => {
    const kwChunks = Core.search(kw, q.question, '', k).map(h => flat[h.i]);
    return { q, chunks: kwChunks, kwRet: retOf(q, kwChunks), ret: retOf(q, kwChunks), answer: '', sec: null, err: '' };
  });
  let dtype = '', evalDevice = '';
  if (model) {
    const pre = Core.embedPrefixes(model.name);
    const vecs = await embedChunks(flat, model, '資料のベクトル化');
    const r = await embed(model, state.map(s => pre.q + s.q.question), { onProgress: (d, t) => progress(`質問のベクトル化中… ${d} / ${t}`) });
    progress(''); dtype = r.dtype; evalDevice = r.device;
    state.forEach((s, i) => { s.chunks = Core.hybridSearch(kw, s.q.question, '', k, r.vectors[i], vecs).map(h => flat[h.i]); s.ret = retOf(s.q, s.chunks); });
  }
  const answerable = state.filter(s => s.q.must.length);
  const hit = ss => ss.filter(s => s.ret === 1).length, hitKw = ss => ss.filter(s => s.kwRet === 1).length;
  console.error(`\n検索で根拠が上位${k}件に入った割合: ${hit(answerable)} / ${answerable.length}` + (model ? `（キーワードのみ: ${hitKw(answerable)} / ${answerable.length}）` : ''));
  // 回答（--llm があるときだけ）
  const url = llmUrlOf(opt, cfg, false);
  const rules = promptRules(opt, cfg);
  let llmModel = '';
  if (url) {
    llmModel = await llmModelOf(url, opt['llm-model'] || cfg.llmModel);
    const temp = num(get(opt, cfg, 'temp', DEFAULTS.temp), '--temp'), maxTokens = num(get(opt, cfg, 'max-tokens', DEFAULTS.maxTokens), '--max-tokens');
    for (let i = 0; i < state.length; i++) {
      const s = state[i];
      progress(`回答中 ${i + 1} / ${state.length}（${llmModel}）`);
      const p = Core.buildPrompt({ question: s.q.question, chunks: s.chunks, format: 'qa', base: rules.base, extra: rules.extra });
      try { const r = await chat(url, llmModel, p, { temp, maxTokens, timeout: num(get(opt, cfg, 'llm-timeout', 600), '--llm-timeout') }); s.answer = r.answer; s.sec = r.sec; }
      catch (e) { s.err = e.message; }
    }
    progress('');
    const judged = state.map(s => autoJudge(s.q, s.answer));
    const ok = judged.filter(Boolean).length;
    const unans = state.filter(s => !s.q.must.length);
    console.error(`回答の正解（自動判定）: ${ok} / ${state.length}`);
    if (unans.length) console.error(`資料にない質問で「判断できません」と答えた割合: ${unans.filter(s => isRefusal(s.answer)).length} / ${unans.length}`);
    console.error(`根拠番号 [n] を付けた割合: ${answerable.filter(s => /\[\d+\]/.test(s.answer)).length} / ${answerable.length}`);
    const errs = state.filter(s => s.err); if (errs.length) console.error(`エラー ${errs.length} 件（例: ${errs[0].err}）`);
    const secs = state.filter(s => s.sec).map(s => s.sec); if (secs.length) console.error(`平均 ${(secs.reduce((a, b) => a + b, 0) / secs.length).toFixed(2)} 秒/問`);
  }
  // 種類別
  const types = [...new Set(state.map(s => s.q.type))];
  console.error('\n種類別（検索で根拠あり' + (url ? '／回答の正解' : '') + '）:');
  for (const t of types) {
    const ss = state.filter(s => s.q.type === t), a = ss.filter(s => s.q.must.length);
    console.error(`  ${t}: ${a.length ? hit(a) + '/' + a.length : '—'}` + (url ? `／${ss.filter(s => autoJudge(s.q, s.answer)).length}/${ss.length}` : ''));
  }
  // CSV（評価ツールと同じ列）
  const csvPath = opt.csv || (opt.out && opt.out.endsWith('.csv') ? opt.out : null);
  if (csvPath) {
    const rows = state.map(s => {
      const j = autoJudge(s.q, s.answer);
      return { id: s.q.id, type: s.q.type, question: s.q.question, expected: s.q.expected, retrieval: retLabel(s.ret), retrieval_kw: retLabel(s.kwRet),
        sources: s.chunks.map(c => c.source).join(' / '), answer: s.answer || s.err, judge: j === null ? '' : j ? '正解' : '不正解', manual: '', seconds: s.sec ? s.sec.toFixed(2) : '' };
    });
    const head = Object.keys(rows[0]), q = Core.csvCell;   // = + - @ で始まる値は数式にならないようにする
    const st = { base: rules.base.trim() === Core.DEFAULT_BASE.trim() ? '既定' : '変更あり', extra: !rules.extra.trim() ? 'なし' : rules.extra.trim() === Core.DEFAULT_EXTRA.trim() ? '既定' : '変更あり' };
    const csv = '﻿' + [
      `# tool=rag-cli ${VERSION} model=${llmModel || '(回答なし)'} mode=rag search=${model ? 'hybrid' : 'kw'}${model ? ` emb=${model.name} (${engineLabel(evalDevice)}・${dtype})` : ''} topk=${k} chunk=${chunkSize} overlap=${overlap} prompt_base=${st.base} prompt_extra=${st.extra}`,
      `# 基本プロンプト: ${rules.base.trim().replace(/\r?\n/g, ' / ')}`, `# 追加プロンプト: ${rules.extra.trim().replace(/\r?\n/g, ' / ') || '（なし）'}`,
      head.join(','), ...rows.map(r => head.map(h => q(r[h])).join(','))].join('\r\n');
    fs.writeFileSync(csvPath, csv, 'utf8');
    console.error(`\nCSVを保存しました: ${csvPath}`);
  }
}

async function cmdModels(pos, opt) {
  if (pos[0] === 'download') return downloadModel(pos[1], opt);
  const ms = listModels(opt['models-dir']);
  const roots = modelDirs(opt['models-dir']);
  const E = engine();
  console.log(`計算エンジン: ${E.kind === 'native' ? 'ネイティブ版（' + E.note + '）' : 'WASM版（予備） … ' + E.note}`);
  console.log(`モデルを探した場所: ${roots.length ? roots.join(' , ') : '（なし）'}`);
  if (!ms.length) { console.log('埋め込みモデルが見つかりません。「rag models download ruri」でダウンロードするか、models フォルダにモデルのフォルダを置いてください。'); return; }
  for (const m of ms) {
    const onnx = fs.readdirSync(path.join(m.dir, 'onnx')).filter(f => f.endsWith('.onnx'));
    // 本体が別ファイル（model.onnx_data）に分かれているモデルもあるので、onnx フォルダの中身をすべて数える
    const size = fs.readdirSync(path.join(m.dir, 'onnx')).reduce((s, f) => s + fs.statSync(path.join(m.dir, 'onnx', f)).size, 0);
    console.log(`  ${m.name.padEnd(20)} ${(size / 1048576).toFixed(0).padStart(5)} MB  ${onnx.join(', ')}  (${m.dir})`);
  }
}
const CATALOG = { ruri: { repo: 'sirasagi62/ruri-v3-30m-ONNX', dir: 'ruri-v3-30m' }, bge: { repo: 'Xenova/bge-m3', dir: 'bge-m3' },
  gemma: { repo: 'onnx-community/embeddinggemma-2-ONNX', dir: 'embeddinggemma-2' } };   // gemma は文章用の部品（model_*.onnx）だけを取る
async function downloadModel(which, opt) {
  const keys = which === 'all' ? Object.keys(CATALOG) : [which];
  if (!which || keys.some(k => !CATALOG[k])) die('ダウンロードするモデルを指定してください: ruri / bge / gemma / all');
  const root = path.resolve(opt['models-dir'] || path.join(exeDir(), 'models'));
  const base = ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'special_tokens_map.json', '1_Pooling/config.json'];
  const pref = ['onnx/model_quantized.onnx', 'onnx/model_int8.onnx', 'onnx/model_uint8.onnx', 'onnx/model.onnx'];
  for (const k of keys) {
    const { repo, dir } = CATALOG[k];
    console.error(`== ${dir}（${repo}）→ ${path.join(root, dir)}`);
    // blobs=true で、大きいファイルの SHA-256 も受け取る（ダウンロードしたファイルが壊れていないか・すり替わっていないかを確かめるため）
    const r = await fetch(`https://huggingface.co/api/models/${repo}?blobs=true`).catch(e => die(`HuggingFace に接続できません: ${e.message}`));
    if (!r.ok) die(`モデル情報を取得できません（HTTP ${r.status}）`);
    const info = await r.json();
    const sib = new Map((info.siblings || []).map(s => [s.rfilename, s]));
    const names = [...sib.keys()];
    const rev = /^[0-9a-f]{40}$/.test(info.sha || '') ? info.sha : 'main';   // 一覧を取った時点の版に固定する（途中で更新されても混ざらない）
    const files = base.filter(f => names.includes(f));
    const onnx = pref.find(f => names.includes(f)); if (!onnx) die('ONNXファイルが見つかりません');
    files.push(onnx, ...names.filter(n => n.startsWith(onnx + '_data')));
    for (const f of files) {
      const dest = path.join(root, dir, ...f.split('/'));
      if (fs.existsSync(dest)) { console.error(`  （取得済み）${f}`); continue; }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const res = await fetch(`https://huggingface.co/${repo}/resolve/${rev}/${f}`);
      if (!res.ok || !res.body) die(`ダウンロードに失敗しました: ${f}（HTTP ${res.status}）`);
      const total = +res.headers.get('content-length') || 0; let got = 0;
      const tmp = dest + '.part', hash = createHash('sha256');
      // pipeline：書き込みが追いつかないときは受信を待たせ（メモリにためない）、途中のエラーも確実に受け取る
      const count = new Transform({ transform(c, _e, cb) {
        got += c.length; hash.update(c);
        if (total > 2e6) progress(`  ${f} ${(got / 1048576).toFixed(0)} / ${(total / 1048576).toFixed(0)} MB`);
        cb(null, c);
      } });
      try {
        await pipeline(Readable.fromWeb(res.body), count, fs.createWriteStream(tmp));
        const want = sib.get(f)?.lfs?.sha256, size = sib.get(f)?.lfs?.size ?? sib.get(f)?.size;
        if (size != null && got !== size) throw new Error(`大きさが合いません（${got} / ${size} バイト）`);
        if (want && hash.digest('hex') !== want) throw new Error('SHA-256 が合いません（ファイルが壊れているか、別のものです）');
      } catch (e) { fs.rmSync(tmp, { force: true }); progress(''); die(`ダウンロードに失敗しました: ${f}（${e.message}）`); }
      fs.renameSync(tmp, dest); progress('');
      console.error(`  取得しました: ${f}`);
    }
  }
  console.error('完了しました。社内PCで使うときは、models フォルダを rag.exe と同じ場所にコピーしてください。');
}

// 資料から取り出した文章を表示する（PDF や Excel がどう読み取られるかの確認用）
async function cmdText(pos, opt, cfg = {}) {
  if (!pos.length) die('資料のファイルかフォルダを指定してください');
  const { docs, skipped } = await readDocs(pos, opt.exclude || cfg.exclude);
  for (const s of skipped) console.error(`読み込めませんでした: ${s}`);
  writeOut(opt.json ? JSON.stringify(docs, null, 1) + '\n' : docs.map(d => `===== ${d.name} =====\n${d.text.trim()}\n`).join('\n'), opt);
}

function cmdRules(pos, opt, cfg) {
  const r = promptRules(opt, cfg);
  writeOut(`# 基本プロンプト\n${r.base.trim()}\n\n# 追加プロンプト\n${r.extra.trim() || '（なし）'}\n`, opt);
}

/* ---------- 画面版とAPI（このPC内だけ） ---------- */
const MIME = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', wasm: 'application/wasm',
  json: 'application/json; charset=utf-8', md: 'text/markdown; charset=utf-8', txt: 'text/plain; charset=utf-8' };
// 呼び出してよいのは、この PC の中の画面だけ（同じサーバーの画面、file:// で開いたオフライン版、localhost の画面）。
// ほかの Web サイトからの呼び出しは断る（ブラウザで開いた外部サイトに、この PC の計算をさせないため）
const isLocalOrigin = o => !o || o === 'null' || /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(o);
const LOOPBACK_NAMES = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const isLoopbackIP = a => !!a && (a === '::1' || /^(::ffff:)?127\./.test(a));
// 計算の API（/v1/…）は、起動ごとに作る合言葉（トークン）を知っている呼び出しだけ受け付ける。
// 「Origin: null」は file:// だけでなく、外部サイトの sandbox の iframe からも送れるため、Origin だけでは防げない。
// 合言葉はこのサーバーが返す画面（window.RAG_APP.token）にだけ入れる
const MAX_INPUTS = 256, MAX_INPUT_CHARS = 20000, MAX_BODY = 32 * 1024 * 1024;
function startServer(opt) {
  const port = num(opt.port ?? 39871, '--port'), host = opt.host || '127.0.0.1';
  const loopbackOnly = LOOPBACK_NAMES.has(host);
  const token = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString('hex');
  const hasToken = (req, u) => ((req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '') || u.searchParams.get('token') || '') === token;
  const appTag = `<script>window.RAG_APP = { embedUrl: location.origin + '/v1', offline: true, engine: ${JSON.stringify(engine().kind)}, token: ${JSON.stringify(token)} };</script>\n`;
  const deny = (msg, status = 403) => new Response(msg, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  const handler = async (req, srv) => {
    const u = new URL(req.url);
    const origin = req.headers.get('origin');
    if (!isLocalOrigin(origin)) return deny('このサーバーは、この PC の中の画面からだけ使えます');
    // DNS リバインディング対策：127.0.0.1 で待ち受けているときは、宛先の名前（Host）も 127.0.0.1・localhost だけにする
    if (loopbackOnly && !LOOPBACK_NAMES.has(u.hostname.toLowerCase())) return deny('宛先の名前が正しくありません');
    const fromThisPC = isLoopbackIP(srv.requestIP(req)?.address);
    const api = u.pathname.startsWith('/v1/');
    // 計算の API の CORS は、この PC の画面（file:// の null・localhost）にだけ返す。画面（HTML）には CORS を付けない（合言葉を読まれないため）
    const CORS = api && origin ? { 'Access-Control-Allow-Origin': origin, 'Vary': 'Origin', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Authorization' } : {};
    if (req.method === 'OPTIONS') return new Response(null, { status: api ? 204 : 405, headers: CORS });
    try {
      if (api) {
        // 合言葉が無くてもよいのは、この PC で動くブラウザ以外のプログラム（curl など。Origin を付けない）だけ
        if (!hasToken(req, u) && !(fromThisPC && !origin)) return new Response('合言葉（トークン）がありません', { status: 401, headers: CORS });
        if (u.pathname === '/v1/models') return Response.json({ object: 'list', data: listModels(opt['models-dir']).map(m => ({ id: m.name, object: 'model', owned_by: 'local' })) }, { headers: CORS });
        if (u.pathname === '/v1/embeddings' && req.method === 'POST') {
          const j = await req.json();
          const input = Array.isArray(j.input) ? j.input : [j.input];
          if (input.length > MAX_INPUTS) return Response.json({ error: { message: `一度に送れる文章は ${MAX_INPUTS} 件までです` } }, { status: 413, headers: CORS });
          if (input.some(t => String(t).length > MAX_INPUT_CHARS)) return Response.json({ error: { message: `1 件の文章は ${MAX_INPUT_CHARS} 文字までです` } }, { status: 413, headers: CORS });
          const m = findModel(String(j.model || '').replace(/^(app|web):/, ''), opt['models-dir']);
          const r = await embed(m, input.map(String));
          return Response.json({ object: 'list', model: m.name, data: r.vectors.map((v, i) => ({ object: 'embedding', index: i, embedding: Array.from(v) })),
            usage: { prompt_tokens: 0, total_tokens: 0 } }, { headers: { ...CORS, 'X-Rag-Engine': `${r.device}/${r.dtype}` } });
        }
        return new Response('Not Found', { status: 404, headers: CORS });
      }
      // 画面には合言葉が入っているので、ほかの PC からは、表示されたアドレス（?token=… 付き）で開いたときだけ返す（--host 0.0.0.0 のとき）
      if (!fromThisPC && !hasToken(req, u)) return deny('ほかの PC からは、起動したときに表示されたアドレス（token 付き）で開いてください');
      let p = decodeURIComponent(u.pathname.replace(/\/$/, '/index.html')).replace(/^\//, '');
      if (p === 'sample' || p === 'sample/') p = 'sample/index.html';
      const f = SITE[p];
      if (!f) return new Response('Not Found', { status: 404 });
      const ext = p.split('.').pop();
      if (ext === 'html') {
        const html = (await Bun.file(f).text()).replace('<script id="bembed">', appTag + '<script id="bembed">');
        return new Response(html, { headers: { 'Content-Type': MIME.html, 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' } });
      }
      return new Response(Bun.file(f), { headers: { 'Content-Type': MIME[ext] || 'application/octet-stream' } });
    } catch (e) { return Response.json({ error: { message: e.message } }, { status: 500, headers: CORS }); }
  };
  // --port-auto：指定のポートが使われていたら、続きの番号（+9 まで）を順に試す。
  // デスクトップ版は毎回同じポートで開く（ポートが変わると画面の origin が変わり、保存した設定や資料が見えなくなるため）
  const tries = opt['port-auto'] ? Array.from({ length: 10 }, (_, i) => port + i).concat(0) : [port];
  let server, lastErr;
  for (const p of tries) {
    try { server = Bun.serve({ port: p, hostname: host, maxRequestBodySize: MAX_BODY, fetch: handler }); break; } catch (e) { lastErr = e; }
  }
  if (!server) die(`ポート ${port} で待ち受けられません（ほかのアプリが使っている可能性があります）: ${lastErr && lastErr.message}`);
  const url = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${server.port}/`;
  const E = engine();
  console.error(`RAG プロンプトビルダーを起動しました: ${url}`);
  if (!loopbackOnly) console.error(`  注意: ${host} で待ち受けています。ほかの PC からは次のアドレスで開けます（token を知っている人だけ使えます）:\n    http://<この PC の IP アドレス>:${server.port}/?token=${token}`);
  console.error(`  計算エンジン: ${E.kind === 'native' ? 'ネイティブ版' : 'WASM版（予備）… ' + E.note}`);
  console.error(`  埋め込みモデル: ${listModels(opt['models-dir']).map(m => m.name).join(', ') || '（なし）'}`);
  console.error('  このウィンドウを閉じると終了します。');
  if (opt['print-url']) console.log(url);
  return url;
}
function openWindow(url) {
  if (process.platform === 'win32') {
    // Edge のアプリモード（アドレスバーなしのウィンドウ）で開く。無ければ既定のブラウザ
    const r = spawnSync('cmd', ['/c', 'start', '""', 'msedge', `--app=${url}`], { windowsHide: true });
    if (r.status) spawnSync('cmd', ['/c', 'start', '""', url], { windowsHide: true });
  } else if (process.platform === 'darwin') spawnSync('open', [url]);
  else spawnSync('xdg-open', [url]);
}
async function cmdServe(pos, opt) { startServer(opt); await new Promise(() => {}); }
async function cmdApp(pos, opt) { const url = startServer(opt); if (!opt['no-open']) openWindow(url); await new Promise(() => {}); }

/* ---------- 入口 ---------- */
async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { pos, opt } = parseArgs(rest);
  G.quiet = !!opt.quiet;
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h' || opt.help) { process.stdout.write(HELP); return; }
  if (cmd === '--version' || cmd === 'version') { console.log(VERSION); return; }
  const cfg = loadConfig(opt);
  setRunOptions({ device: opt.device || cfg.device || 'cpu', threads: num(opt.threads ?? cfg.threads ?? 0, '--threads') });
  const table = { index: cmdIndex, search: cmdSearch, prompt: cmdPrompt, ask: cmdAsk, eval: cmdEval, models: cmdModels, rules: cmdRules, text: cmdText, shell: cmdShell, serve: cmdServe, app: cmdApp };
  if (!table[cmd]) die(`不明なコマンドです: ${cmd}（rag help で使い方を表示）`);
  await table[cmd](pos, opt, cfg);
}
main().catch(e => die(e && e.message ? e.message : String(e)));
