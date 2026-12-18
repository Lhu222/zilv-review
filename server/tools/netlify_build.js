"use strict";
/*
 * 构建脚本 —— 把交付页面复制成静态目录首页
 *
 * Netlify 静态托管只发布 publish 目录（dist/），所以需要一个 dist/index.html。
 * 页面源文件就在仓库根目录，改名复制一份即可，不需要任何打包器。
 * 以后页面有更新，只需覆盖根目录那个 html 再推送，构建会自动同步。
 */

const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..", "..");
const SRC = path.join(ROOT, "自律复习备考-云端版.html");
const OUT_DIR = path.join(ROOT, "dist");
const OUT = path.join(OUT_DIR, "index.html");

function main() {
  if (!fs.existsSync(SRC)) {
    console.error("[构建失败] 找不到页面源文件：" + SRC);
    process.exit(1);
  }
  const buf = fs.readFileSync(SRC);
  /* 页面过小通常意味着文件被截断，宁可失败也不要发布一个空站 */
  if (buf.length < 20000) {
    console.error("[构建失败] 页面只有 " + buf.length + " 字节，疑似内容不完整");
    process.exit(1);
  }
  if (buf.indexOf("</html>") < 0) {
    console.error("[构建失败] 页面缺少 </html>，疑似内容被截断");
    process.exit(1);
  }
  fs.mkdirSync(OUT_DIR, { recursive: true });
  /* 内容没变就不重写，让平台构建步骤几乎瞬间结束 */
  if (fs.existsSync(OUT) && fs.readFileSync(OUT).equals(buf)) {
    console.log("[构建跳过] dist/index.html 已是最新（" + buf.length + " 字节）");
    return;
  }
  fs.writeFileSync(OUT, buf);
  console.log("[构建完成] dist/index.html = " + buf.length + " 字节");
}

main();
