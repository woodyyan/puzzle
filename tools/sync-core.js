"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {createHash} = require("node:crypto");
const root = path.resolve(__dirname, "..");
const corePath = path.join(root, "shared/puzzle-core.js");
const htmlPath = path.join(root, "index.html");
const clientPath = path.join(root, "wechat-client/generated/puzzle-core.js");

function inlineHtml(html, source){
  if(!source.endsWith("\n") || /<\/script\b/i.test(source)){
    throw new Error("共享核心必须以换行结束，且不能包含 script 结束标签");
  }
  const digest = createHash("sha256").update(source).digest("hex");
  const block = "<script>\n// PUZZLE_CORE_START sha256:" + digest + "\n" + source +
    "// PUZZLE_CORE_END\n</script>\n";
  const startCount = (html.match(/PUZZLE_CORE_START/g) || []).length;
  const endCount = (html.match(/PUZZLE_CORE_END/g) || []).length;
  if(startCount === 0 && endCount === 0){
    const first = html.indexOf("<script>");
    if(first < 0) throw new Error("找不到原网页经典 script，不生成网页兜底");
    return html.slice(0,first) + block + html.slice(first);
  }
  const region = /<script>\n\/\/ PUZZLE_CORE_START sha256:[a-f0-9]{64}\n[\s\S]*?\/\/ PUZZLE_CORE_END\n<\/script>\n/g;
  if(startCount !== 1 || endCount !== 1 || Array.from(html.matchAll(region)).length !== 1){
    throw new Error("共享核心内联标记不完整或重复，不修改网页");
  }
  return html.replace(region, () => block);
}

function main(){
  const args = process.argv.slice(2);
  if(args.some(arg => arg !== "--check")) throw new Error("仅支持 --check 参数");
  const check = args.includes("--check");
  const source = fs.readFileSync(corePath,"utf8");
  const html = fs.readFileSync(htmlPath,"utf8");
  const expectedHtml = inlineHtml(html,source);
  const client = fs.existsSync(clientPath) ? fs.readFileSync(clientPath,"utf8") : null;
  const changed = [];
  if(html !== expectedHtml) changed.push([htmlPath,expectedHtml]);
  if(client !== source) changed.push([clientPath,source]);
  if(check){
    if(changed.length){
      for(const [file] of changed) console.error("核心未同步：" + path.relative(root,file));
      process.exitCode = 1;
    }else{
      console.log("共享核心同步检查通过");
    }
    return;
  }
  for(const [file,content] of changed) fs.writeFileSync(file,content);
  console.log("共享核心已同步，sha256:" + createHash("sha256").update(source).digest("hex"));
}

module.exports = {inlineHtml};
if(require.main === module){
  try{ main(); }catch(error){ console.error(error.message); process.exitCode = 1; }
}
