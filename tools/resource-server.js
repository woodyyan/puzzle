"use strict";

const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const root = path.resolve(__dirname, "..");
const { buildCatalog } = require("./sync-content");
const catalog = buildCatalog();
const port = Number(process.env.PUZZLE_RESOURCE_PORT || 8787);
const allowed = new Set(Object.keys(catalog.assets).map((asset) => "/" + asset));
allowed.add("/manifest.json");

const server = http.createServer((request, response) => {
  let pathname;
  try { pathname = decodeURIComponent(new URL(request.url, "http://127.0.0.1").pathname); }
  catch (error) { response.writeHead(400); response.end(); return; }
  if (!allowed.has(pathname) || !["GET", "HEAD"].includes(request.method)) {
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("Resource not found");
    return;
  }
  const file = path.join(root, pathname.slice(1));
  fs.stat(file, (error, stats) => {
    if (error || !stats.isFile()) { response.writeHead(404); response.end(); return; }
    response.writeHead(200, {
      "Content-Type": pathname.endsWith(".webp") ? "image/webp" : "application/json; charset=utf-8",
      "Content-Length": stats.size,
      "Cache-Control": "no-cache",
      "Access-Control-Allow-Origin": "*"
    });
    if (request.method === "HEAD") response.end();
    else {
      const stream = fs.createReadStream(file);
      stream.on("error", () => response.destroy());
      stream.pipe(response);
    }
  });
});
server.on("error", (error) => { console.error("资源服务启动失败：" + error.message); process.exitCode = 1; });
server.listen(port, "127.0.0.1", () => console.log("本地拼图资源服务：http://127.0.0.1:" + port + "，" + Object.keys(catalog.assets).length + "张关卡图；仅用于开发。"));
