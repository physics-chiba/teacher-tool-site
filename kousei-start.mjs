#!/usr/bin/env node
/* ===========================================================================
   学校ホームページ 文章作成・校正ツール ── 起動スクリプト
   ---------------------------------------------------------------------------
   使い方：
     このファイルと kousei.html を同じフォルダに置き、そのフォルダで
       node kousei-start.mjs
     と実行してください。ブラウザが自動で開きます（開かない場合は
     表示されたアドレスをブラウザに貼り付けてください）。

   しくみ：
     ・自分のパソコンの中だけで動く小さなサーバーです（127.0.0.1 のみ）。
       外部のネットワークからは接続できません。
     ・AI機能は、パソコンにインストール済みの Claude Code（claude コマンド）を
       裏側で呼び出します。APIキーは使いません。
     ・送信した文章・写真はこのスクリプトには保存されません（写真は処理中だけ
       一時フォルダに置き、終わったら削除します）。
   =========================================================================== */

import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { spawn, execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAGE = path.join(HERE, "kousei.html");
const HOST = "127.0.0.1";
const PORT_FIRST = 8765;
const TIMEOUT_MS = 5 * 60 * 1000;      // claude 1回あたりの上限
const MAX_BODY = 40 * 1024 * 1024;     // 受け取るリクエストの上限（写真込み）

/* claude コマンドの場所（Windowsでは claude.cmd のこともある） */
const CLAUDE_CANDIDATES = process.platform === "win32"
  ? ["claude.cmd", "claude.exe", "claude"]
  : ["claude"];
let CLAUDE_BIN = null;
let CLAUDE_VERSION = null;
let CLAUDE_DETAIL = "";

function tryVersion(bin){
  return new Promise(resolve => {
    execFile(bin, ["--version"], {timeout:20000, shell:process.platform === "win32"}, (err, stdout) => {
      if(err) return resolve(null);
      resolve(String(stdout).trim().split("\n")[0]);
    });
  });
}
async function detectClaude(){
  for(const bin of CLAUDE_CANDIDATES){
    const v = await tryVersion(bin);
    if(v){ CLAUDE_BIN = bin; CLAUDE_VERSION = v; CLAUDE_DETAIL = ""; return true; }
  }
  CLAUDE_BIN = null; CLAUDE_VERSION = null;
  CLAUDE_DETAIL = "claude コマンドを実行できませんでした（PATH に見つからないか、まだログインしていない可能性があります）。";
  return false;
}

/* claude が余計なファイルを読み込まないよう、空の作業フォルダを用意する */
const WORKDIR = await fsp.mkdtemp(path.join(os.tmpdir(), "kousei-work-"));

/* --------------------------------------------------------------------------
   claude -p の実行
   -------------------------------------------------------------------------- */
async function runClaude({system, prompt, schema, model, images}){
  let imgDir = null, imgPaths = [];
  try{
    if(images && images.length){
      imgDir = await fsp.mkdtemp(path.join(os.tmpdir(), "kousei-img-"));
      for(let i = 0; i < images.length; i++){
        const p = path.join(imgDir, "photo" + (i + 1) + ".jpg");
        await fsp.writeFile(p, Buffer.from(images[i], "base64"));
        imgPaths.push(p);
      }
    }

    const args = [
      "-p",
      "--output-format", "json",
      "--model", model || "sonnet",
      "--system-prompt", system,
      "--json-schema", JSON.stringify(schema),
      "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
      "--permission-mode", "dontAsk",
      "--max-turns", imgPaths.length ? "6" : "1"
    ];
    if(imgPaths.length){
      args.push("--allowedTools", "Read", "--add-dir", imgDir);
    }else{
      args.push("--disallowedTools", "Bash,Edit,Write,Read,Glob,Grep,Task,WebSearch,WebFetch");
    }

    let full = prompt;
    if(imgPaths.length){
      full += "\n\n【写真】次のファイルをReadツールで読み、内容を確認してください。\n" +
        imgPaths.map((p, i) => "写真" + (i + 1) + "：" + p).join("\n");
    }

    const out = await new Promise((resolve, reject) => {
      const child = spawn(CLAUDE_BIN, args, {
        cwd: WORKDIR,
        shell: process.platform === "win32",
        env: {...process.env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1"}
      });
      let so = "", se = "";
      const timer = setTimeout(() => { child.kill("SIGTERM"); reject(new Error("時間内に応答がありませんでした（5分でタイムアウト）。文章を短くしてお試しください。")); }, TIMEOUT_MS);
      child.stdout.on("data", d => so += d);
      child.stderr.on("data", d => se += d);
      child.on("error", e => { clearTimeout(timer); reject(new Error("claude コマンドを起動できませんでした：" + e.message)); });
      child.on("close", code => {
        clearTimeout(timer);
        if(code !== 0 && !so.trim()){
          reject(new Error("claude コマンドが異常終了しました（終了コード " + code + "）。" +
            (se.trim() ? "\n" + se.trim().slice(0, 400) : "")));
          return;
        }
        resolve(so);
      });
      child.stdin.end(full, "utf8");
    });

    let j;
    try{ j = JSON.parse(out); }
    catch(e){ throw new Error("claude の応答を解釈できませんでした。\n" + out.slice(0, 400)); }
    if(j.is_error){
      throw new Error("claude がエラーを返しました：" + String(j.result || j.subtype || "").slice(0, 400));
    }
    if(j.structured_output) return j.structured_output;
    // 構造化出力が得られなかった場合は本文からJSONを拾う
    const t = String(j.result || "");
    const a = t.indexOf("{"), b = t.lastIndexOf("}");
    if(a >= 0 && b > a){
      try{ return JSON.parse(t.slice(a, b + 1)); }catch(e){ /* fallthrough */ }
    }
    throw new Error("結果を組み立てられませんでした。もう一度お試しください。");
  }finally{
    if(imgDir) fsp.rm(imgDir, {recursive:true, force:true}).catch(() => {});
  }
}

/* --------------------------------------------------------------------------
   サーバー
   -------------------------------------------------------------------------- */
function readBody(req){
  return new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on("data", c => {
      n += c.length;
      if(n > MAX_BODY){ reject(new Error("送信内容が大きすぎます（写真の枚数を減らしてください）。")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
function json(res, code, obj){
  const b = Buffer.from(JSON.stringify(obj), "utf8");
  res.writeHead(code, {"content-type":"application/json; charset=utf-8", "content-length":b.length,
    "cache-control":"no-store"});
  res.end(b);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://" + HOST);

  /* 他のウェブサイトから呼び出されないよう、同一オリジン以外は拒否する */
  const origin = req.headers.origin;
  if(origin && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)){
    return json(res, 403, {ok:false, error:"許可されていない呼び出し元です。"});
  }

  if(req.method === "GET" && (url.pathname === "/" || url.pathname === "/kousei.html")){
    try{
      const html = await fsp.readFile(PAGE);
      res.writeHead(200, {"content-type":"text/html; charset=utf-8", "content-length":html.length,
        "cache-control":"no-store"});
      return res.end(html);
    }catch(e){
      res.writeHead(500, {"content-type":"text/plain; charset=utf-8"});
      return res.end("kousei.html が見つかりません。\nこのスクリプトと同じフォルダに置いてください。\n探した場所：" + PAGE);
    }
  }

  if(req.method === "GET" && url.pathname === "/health"){
    if(!CLAUDE_BIN) await detectClaude();
    return json(res, 200, {ok:true, claude:CLAUDE_VERSION, detail:CLAUDE_DETAIL, workdir:WORKDIR});
  }

  if(req.method === "POST" && url.pathname === "/ai"){
    if(!CLAUDE_BIN && !await detectClaude()){
      return json(res, 200, {ok:false, error:"claude コマンドが見つかりません。Claude Code をインストールし、一度ログインしてください。"});
    }
    let body;
    try{ body = JSON.parse(await readBody(req)); }
    catch(e){ return json(res, 200, {ok:false, error:e.message || "送信内容を読み取れませんでした。"}); }
    if(!body || typeof body.prompt !== "string" || !body.schema){
      return json(res, 200, {ok:false, error:"送信内容が不足しています。"});
    }
    const started = Date.now();
    const label = (body.images && body.images.length) ? "（写真 " + body.images.length + " 枚つき）" : "";
    console.log("  → Claude に依頼中" + label + " …");
    try{
      const data = await runClaude({
        system: String(body.system || ""),
        prompt: body.prompt,
        schema: body.schema,
        model: ["sonnet","opus","haiku"].includes(body.model) ? body.model : "sonnet",
        images: Array.isArray(body.images) ? body.images.slice(0, 8) : []
      });
      console.log("  ✓ 完了（" + Math.round((Date.now() - started) / 1000) + "秒）");
      return json(res, 200, {ok:true, data});
    }catch(e){
      console.log("  × 失敗：" + e.message.split("\n")[0]);
      return json(res, 200, {ok:false, error:e.message});
    }
  }

  res.writeHead(404, {"content-type":"text/plain; charset=utf-8"});
  res.end("not found");
});

/* --------------------------------------------------------------------------
   起動
   -------------------------------------------------------------------------- */
function listen(port, tries){
  return new Promise((resolve, reject) => {
    server.once("error", err => {
      if(err.code === "EADDRINUSE" && tries > 0) resolve(listen(port + 1, tries - 1));
      else reject(err);
    });
    server.listen(port, HOST, () => resolve(port));
  });
}
function openBrowser(u){
  const cmd = process.platform === "darwin" ? "open"
            : process.platform === "win32" ? "start" : "xdg-open";
  try{
    if(process.platform === "win32") spawn("cmd", ["/c", "start", "", u], {detached:true, stdio:"ignore"}).unref();
    else spawn(cmd, [u], {detached:true, stdio:"ignore"}).unref();
  }catch(e){ /* 開けなくても手動で開けばよい */ }
}

if(!fs.existsSync(PAGE)){
  console.error("\n  kousei.html が見つかりません。");
  console.error("  このスクリプトと同じフォルダに kousei.html を置いてください。");
  console.error("  探した場所：" + PAGE + "\n");
  process.exit(1);
}

const ok = await detectClaude();
const port = await listen(PORT_FIRST, 20);
const addr = "http://" + HOST + ":" + port + "/";

console.log("");
console.log("  学校ホームページ 文章作成・校正ツール");
console.log("  ────────────────────────────────────────────");
console.log("  アドレス   : " + addr);
console.log("  AI（Claude): " + (ok ? "利用できます（" + CLAUDE_VERSION + "）" : "使えません → " + CLAUDE_DETAIL));
if(!ok){
  console.log("               ※ AIなしでも、オフラインの校正チェックは使えます。");
  console.log("               ※ 使えるようにするには Claude Code をインストールし、");
  console.log("                  ターミナルで claude と入力して一度ログインしてください。");
}
console.log("  APIキー     : 使いません");
console.log("  公開範囲   : このパソコンの中だけ（外部からは接続できません）");
console.log("");
console.log("  終了するには、この画面で Ctrl + C を押してください。");
console.log("");
openBrowser(addr);

process.on("SIGINT", async () => {
  await fsp.rm(WORKDIR, {recursive:true, force:true}).catch(() => {});
  console.log("\n  終了しました。\n");
  process.exit(0);
});
