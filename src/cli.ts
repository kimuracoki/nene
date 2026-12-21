#!/usr/bin/env node
// nene コマンド。dev・build・preview は内部で Vite を使い、vite.config があればその設定も読み込む

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compileProgram } from "./compiler.ts";
import { format } from "./format.ts";
import { prerenderSite } from "./prerender.ts";
import { runTestFile, testFiles, type TestResult } from "./testing.ts";
import { displayWidth, formatError } from "./report.ts";
import { CompileError } from "./syntax.ts";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const version: string = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")).version;
const color = process.stderr.isTTY && !process.env.NO_COLOR;
const paint = (code: string, s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);

interface Command {
  usage: string;
  summary: string;
  run: (args: string[]) => Promise<void> | void;
}

const commands: Record<string, Command> = {
  new: {
    usage: "new <名前>",
    summary: "新しいプロジェクトを作る",
    run: (args) => createProject(args[0] ?? usage()),
  },
  dev: {
    usage: "dev [--port 5173]",
    summary: "開発サーバーを起動する（保存すると自動で再読み込み）",
    run: async (args) => {
      const { createServer } = await import("vite");
      const root = projectDir();
      const server = await createServer({ ...(await viteOptions(root)), server: { port: port(args, 5173) } });
      await server.listen();
      server.printUrls();
    },
  },
  build: {
    usage: "build [--base /repo/] [--out dist]",
    summary: "公開用のファイルを出力する",
    run: async (args) => {
      const { build, loadEnv } = await import("vite");
      const root = projectDir();
      const [entry] = entries(root);
      checkAll(entries(root));
      const outDir = resolve(root, option(args, "--out") ?? "dist");
      const base = normalizeBase(option(args, "--base") ?? "/");
      await build({ ...(await viteOptions(root)), base, build: { outDir, emptyOutDir: true } });
      writeFallbacks(outDir, base);
      const pages = prerenderSite({ outDir, entry, base, env: loadEnv("production", root, "NENE_") });
      const where = relative(process.cwd(), outDir) || ".";
      console.log(`\n${paint("32", "✓")} ${where}/ に出力しました（置き場所: ${base}、HTML にしたページ: ${pages.length}）`);
    },
  },
  preview: {
    usage: "preview [--port 4173]",
    summary: "build で出力したものを、公開したときと同じように手元で動かす",
    run: async (args) => {
      const { preview } = await import("vite");
      const root = projectDir();
      const outDir = resolve(root, option(args, "--out") ?? "dist");
      if (!existsSync(join(outDir, "index.html"))) fail("まだ出力がありません。先に nene build を実行してください");
      const options = { ...(await viteOptions(root)), base: builtBase(outDir), build: { outDir } };
      const server = await preview({ ...options, preview: { port: port(args, 4173) } });
      server.printUrls();
    },
  },
  check: {
    usage: "check [File]",
    summary: "型検査だけを行う（省略すると index.html の入口と test/ のファイル）",
    run: (args) => {
      if (args[0]) checkAll([resolve(args[0])], false);
      else {
        const root = projectDir();
        checkAll(entries(root));
        checkAll(testFiles(root), false);
      }
      console.log(`${paint("32", "✓")} エラーはありません`);
    },
  },
  test: {
    usage: "test [File...]",
    summary: "test/ の下のテストを実行する（tests :: [Test] を export したファイル）",
    run: (args) => runTests(args.length > 0 ? args.map((a) => resolve(a)) : testFiles(projectDir())),
  },
  fmt: {
    usage: "fmt [Path...] [--check]",
    summary: "整形する（フォルダならその中の .nn すべて。省略するとこのフォルダ）。--check は確かめるだけ",
    run: (args) => {
      const check = args.includes("--check");
      const given = args.filter((a) => a !== "--check");
      const files = (given.length > 0 ? given : ["."]).flatMap((f) => (statSync(f).isDirectory() ? nnFiles(resolve(f)) : [resolve(f)]));
      const changed = files.filter((file) => {
        const src = readFileSync(file, "utf8");
        const out = format(src);
        if (out === src) return false;
        if (!check) writeFileSync(file, out);
        return true;
      });
      for (const file of changed) console.log(`${check ? "整形が必要" : "整形した"}: ${relative(process.cwd(), file)}`);
      if (check && changed.length > 0) process.exit(1);
      if (changed.length === 0) console.log(`${paint("32", "✓")} 整形済みです（${files.length} ファイル）`);
    },
  },
  lsp: {
    usage: "lsp",
    summary: "言語サーバーを起動する（エディタから使う）",
    run: async () => {
      await import("./lsp.ts");
    },
  },
};

function usage(): never {
  const width = Math.max(...Object.values(commands).map((c) => displayWidth(c.usage)));
  const lines = Object.values(commands).map((c) => `  nene ${c.usage}${" ".repeat(width - displayWidth(c.usage))}  ${c.summary}`);
  console.error(`Nene ${version}\n\n使い方:\n${lines.join("\n")}`);
  process.exit(2);
}

function fail(message: string): never {
  console.error(`${paint("1;31", "エラー")} ${message}`);
  process.exit(1);
}

// ---- 引数 ----

function option(args: string[], name: string): string | null {
  const i = args.indexOf(name);
  return i >= 0 ? (args[i + 1] ?? usage()) : null;
}

function port(args: string[], fallback: number): number {
  const p = Number(option(args, "--port") ?? fallback);
  if (!Number.isInteger(p) || p <= 0) fail("--port には数を書いてください");
  return p;
}

// 置き場所は / で始まり / で終わる形にそろえる（repo → /repo/）
function normalizeBase(base: string): string {
  const inner = base.replace(/^\/+|\/+$/g, "");
  return inner ? `/${inner}/` : "/";
}

// ---- プロジェクト ----

function projectDir(): string {
  const root = process.cwd();
  if (!existsSync(join(root, "index.html"))) {
    fail("index.html が見つかりません。プロジェクトのフォルダで実行してください（新しく作るときは nene new <名前>）");
  }
  return root;
}

// index.html の <script src="/src/Main.nn"> から入口のファイルを探す
function entries(root: string): string[] {
  const html = readFileSync(join(root, "index.html"), "utf8");
  const srcs = [...html.matchAll(/<script[^>]*src="([^"]+\.nn)"/g)].map((m) => m[1]);
  if (srcs.length === 0) fail("index.html に .nn を読み込む <script> がありません");
  return srcs.map((src) => join(root, src.replace(/^\//, "")));
}

// 型検査をして、エラーがあれば該当する行つきで出して終わる
function checkAll(files: string[], requireMain = true) {
  const errors: CompileError[] = [];
  for (const file of files) {
    try {
      compileProgram(file, { requireMain });
    } catch (e) {
      if (!(e instanceof CompileError)) throw e;
      errors.push(...e.all);
    }
  }
  if (errors.length === 0) return;
  for (const err of errors) console.error(formatError(err, { cwd: process.cwd(), color }) + "\n");
  console.error(paint("31", `${errors.length} 個のエラーがあります`));
  process.exit(1);
}

function runTests(files: string[]) {
  if (files.length === 0) fail("テストがありません。test/ の下に、tests :: [Test] を export するファイルを作ってください");
  const errors: CompileError[] = [];
  const results: TestResult[] = [];
  for (const file of files) {
    let fileResults: TestResult[];
    try {
      fileResults = runTestFile(file);
    } catch (e) {
      if (e instanceof CompileError) {
        errors.push(...e.all);
        continue;
      }
      // パターンの漏れなど、実行中に止まったもの
      fileResults = [{ file, name: ["（実行中に止まりました）"], passed: false, actual: e instanceof Error ? e.message : String(e) }];
    }
    console.log(paint("1", relative(process.cwd(), file)));
    for (const r of fileResults) {
      const name = r.name.join(" › ");
      if (r.passed) {
        console.log(`  ${paint("32", "✓")} ${paint("2", name)}`);
        continue;
      }
      console.log(`  ${paint("31", "✗")} ${name}`);
      if (r.expected !== undefined) console.log(`      期待: ${paint("32", r.expected)}`);
      if (r.actual !== undefined) console.log(`      実際: ${paint("31", r.actual)}`);
    }
    results.push(...fileResults);
  }
  for (const err of errors) console.error("\n" + formatError(err, { cwd: process.cwd(), color }));
  const failed = results.filter((r) => !r.passed).length;
  const summary = [`${results.length - failed} 件成功`, failed > 0 ? `${failed} 件失敗` : "", errors.length > 0 ? `${errors.length} 個の型エラー` : ""];
  console.log(`\n${failed + errors.length > 0 ? paint("31", "✗") : paint("32", "✓")} ${summary.filter(Boolean).join("、")}`);
  if (failed + errors.length > 0) process.exit(1);
}

async function viteOptions(root: string) {
  const { default: nene } = await import("./vite.ts");
  return { root, plugins: [nene()], logLevel: "info" as const };
}

// HTML にしていない URL を直接開いたときも、アプリが表示されるようにする（中身の空の枠を返す）。
// 404.html は GitHub Pages など、_redirects は Netlify や Cloudflare Pages が読む。静的生成より先に写す
function writeFallbacks(outDir: string, base: string) {
  copyFileSync(join(outDir, "index.html"), join(outDir, "404.html"));
  writeFileSync(join(outDir, "_redirects"), `${base}* ${base}404.html 200\n`);
}

// build で出力した index.html から、置き場所を読み取る（<script src="/repo/assets/...">）
function builtBase(outDir: string): string {
  const html = readFileSync(join(outDir, "index.html"), "utf8");
  return html.match(/<script[^>]*src="([^"]*\/)assets\//)?.[1] ?? "/";
}

// フォルダの中の .nn（node_modules と dist は除く）
function nnFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.name.startsWith(".") || e.name === "node_modules" || e.name === "dist") return [];
    const path = join(dir, e.name);
    if (e.isDirectory()) return nnFiles(path);
    return e.name.endsWith(".nn") ? [path] : [];
  });
}

// ---- nene new ----

function createProject(name: string) {
  const dir = resolve(name);
  if (existsSync(dir) && readdirSync(dir).length > 0) fail(`${name} はすでにあり、空ではありません`);
  // npm から入れたものではなく手元のリポジトリから動かしているときは、そのリポジトリを依存先にする
  const real = realpathSync(packageRoot);
  const local = !real.split(/[\\/]/).includes("node_modules");
  // Windows の \ は package.json の文字列の中でエスケープとして読まれるので、/ にそろえる
  const path = real.split("\\").join("/");
  const dependency = local ? `file:${path}` : `^${version}`;
  const uiDependency = local ? `file:${path}/ui` : `^${version}`; // nene-lang-ui は nene-lang と同じ版で出す
  copyTemplate(join(packageRoot, "template"), dir, { name: basename(dir), dependency, uiDependency });
  if (local) console.log(paint("2", `（手元の ${real} を使うプロジェクトとして作ります）\n`));
  console.log(`${paint("32", "✓")} ${name} を作りました

  cd ${relative(process.cwd(), dir) || "."}
  npm install
  npm run dev
`);
}

// テンプレートを写す。文字のファイルは {{name}} などを置き換え、gitignore は .gitignore にする
// （npm はパッケージに .gitignore を含めないため、テンプレートでは名前を変えてある）
function copyTemplate(from: string, to: string, vars: Record<string, string>) {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from)) {
    const src = join(from, entry);
    const dest = join(to, entry === "gitignore" ? ".gitignore" : entry);
    if (statSync(src).isDirectory()) {
      copyTemplate(src, dest, vars);
    } else if (/\.(nn|md|json|html|svg|txt)$/.test(entry) || entry === "gitignore") {
      writeFileSync(dest, readFileSync(src, "utf8").replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] ?? ""));
    } else {
      copyFileSync(src, dest);
    }
  }
}

// ---- 入口 ----

const [name, ...args] = process.argv.slice(2);
if (name === "--version" || name === "-v") {
  console.log(version);
} else if (name && Object.hasOwn(commands, name)) {
  await commands[name].run(args);
} else {
  usage();
}
