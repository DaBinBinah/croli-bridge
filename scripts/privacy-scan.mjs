#!/usr/bin/env node
// 提交前的脱敏检查：扫已跟踪的文件，看有没有长得像真实凭据或个人信息的东西。
// 只认形状，不认具体值，所以这个脚本自己可以进仓库。退出码 0 = 干净，1 = 有命中。
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(process.argv[2] ?? ".");

const ALLOW = [
  /@example\.(com|org|net)\b/i,
  /@users\.noreply\.github\.com\b/i,
  /\bgit@github\.com\b/i,
  /\bnpm@/i,
];

const RULES = [
  ["email", /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g],
  ["cn-phone", /(?<![\d.])1[3-9]\d{9}(?![\d.])/g],
  ["jwt", /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g],
  ["croli-key", /\bcsk_[A-Za-z0-9_-]{16,}/g],
  ["oauth-callback", /\/callback\?code=[A-Za-z0-9_-]{16,}/g],
  ["private-key", /-----BEGIN (?:EC |RSA |OPENSSH )?PRIVATE KEY-----/g],
  ["npm-token", /\bnpm_[A-Za-z0-9]{30,}/g],
  ["github-token", /\bgh[pousr]_[A-Za-z0-9]{30,}/g],
  ["home-path", /(?:\/Users\/|\/home\/|C:\\Users\\)(?!ubuntu\b|runner\b|you\b|name\b|me\b|<)[A-Za-z0-9._-]+/g],
];

const files = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" })
  .split("\0")
  // tests/ 里全是编出来的夹具（假邮箱、假 key），不扫。
  .filter(
    (file) =>
      file &&
      !file.startsWith("tests/") &&
      !/\.(png|jpg|jpeg|gif|ico|svg|lock)$/i.test(file),
  );

const hits = [];
for (const file of files) {
  let text;
  try {
    text = readFileSync(resolve(root, file), "utf8");
  } catch {
    continue;
  }
  text.split("\n").forEach((line, index) => {
    for (const [name, pattern] of RULES) {
      for (const match of line.matchAll(pattern)) {
        if (ALLOW.some((allowed) => allowed.test(match[0]))) continue;
        hits.push(`${file}:${index + 1} ${name}`);
      }
    }
  });
}

if (hits.length) {
  console.error(`privacy scan: ${hits.length} 处疑似敏感信息`);
  for (const hit of hits) console.error(`  ${hit}`);
  process.exit(1);
}
console.log(`privacy scan: OK (${files.length} files)`);
