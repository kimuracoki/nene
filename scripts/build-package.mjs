// 配布用の JavaScript を build/ に出力する（npm publish の前に自動で実行される）。
// rm や cp を使わないのは、Windows の npm（cmd.exe）でも動かすため
import { execFileSync } from "node:child_process";
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
rmSync(join(root, "build"), { recursive: true, force: true });
execFileSync(process.execPath, [join(root, "node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.build.json"], { cwd: root, stdio: "inherit" });
cpSync(join(root, "src", "lib"), join(root, "build", "lib"), { recursive: true });
