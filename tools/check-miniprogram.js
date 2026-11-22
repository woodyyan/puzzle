"use strict";

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createHash } = require("node:crypto");
const ROOT = path.resolve(__dirname, "../wechat-client");
const EXTENSIONS = [".js", ".json", ".wxml", ".wxss"];
const REQUIRED_PAGE_EXTENSIONS = [".js", ".wxml"];
const SOURCE_FILE_LIMIT = 500;
const MAIN_PACKAGE_LIMIT = 2 * 1024 * 1024;
const TOTAL_PACKAGE_LIMIT = 20 * 1024 * 1024;

function withoutLiterals(source) {
  return source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, (value) => " ".repeat(value.length));
}

function checkJavaScript(source, filename) {
  const errors = [];
  try { new vm.Script(source, { filename }); }
  catch (error) { errors.push(filename + "：JS 语法错误：" + error.message); }
  const code = withoutLiterals(source);
  const browserGlobals = /\b(window|document|localStorage|sessionStorage|navigator|location|XMLHttpRequest|HTMLCanvasElement|Image|Audio|alert|fetch|requestAnimationFrame|cancelAnimationFrame)\b/g;
  for (const match of code.matchAll(browserGlobals)) {
    const before = code.slice(0, match.index).trimEnd();
    if (before.endsWith(".")) continue;
    errors.push(filename + "：引用浏览器全局 " + match[0]);
  }
  if (/\b(?:globalThis|global|self)\s*\.\s*(?:window|document|localStorage|sessionStorage|navigator|location|fetch)\b/.test(code)) {
    errors.push(filename + "：通过全局对象引用浏览器 API");
  }
  return errors;
}

function checkWxml(source, filename, handlers = new Set()) {
  const errors = [];
  const markup = source.replace(/<!--[\s\S]*?-->/g, "");
  for (const match of markup.matchAll(/\{\{([\s\S]*?)\}\}/g)) {
    const expression = withoutLiterals(match[1]);
    if (/\?\.|=>|\b[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*\s*\(|[\])}]\s*\(/.test(expression)) {
      errors.push(filename + "：WXML 不支持可选链、箭头或方法调用表达式：" + match[1].trim());
    }
    if (/\b(?:window|document|require|localStorage)\b/.test(expression)) {
      errors.push(filename + "：WXML 引用不支持的全局");
    }
  }
  const tags = markup.replace(/\{\{[\s\S]*?\}\}/g, "__EXPRESSION__");
  const stack = [];
  for (const match of tags.matchAll(/<\s*(\/?)\s*([\w:-]+)\b([^<>]*?)>/g)) {
    const [, closing, name, attributes] = match;
    if (closing) {
      if (stack.pop() !== name) errors.push(filename + "：WXML 标签未正确配对：" + name);
      continue;
    }
    if (!/\/\s*$/.test(attributes)) stack.push(name);
  }
  if (stack.length) errors.push(filename + "：WXML 未关闭标签：" + stack.join(", "));
  for (const match of markup.matchAll(/\b((?:capture-)?(?:bind|catch):?[\w-]+)\s*=\s*(["'])(.*?)\2/g)) {
    const handler = match[3];
    if (!/^[A-Za-z_$][\w$]*$/.test(handler) || !handlers.has(handler)) {
      errors.push(filename + "：事件 " + match[1] + " 缺少真实 JS handler：" + handler);
    }
  }
  if (/<\s*(?:a|script|iframe|html|body)\b|\bhref\s*=/i.test(tags)) {
    errors.push(filename + "：包含浏览器标签或 href，应使用微信组件与页面导航");
  }
  return errors;
}

function isIgnored(relative, rules) {
  return rules.some((rule) => {
    if (!rule || typeof rule.value !== "string") return false;
    const value = rule.value.replace(/^\.\//, "").replace(/\/$/, "");
    if (rule.type === "folder") return relative === value || relative.startsWith(value + "/");
    if (rule.type === "file") return relative === value;
    if (rule.type === "suffix") return relative.endsWith(value);
    if (rule.type === "prefix") return relative.startsWith(value);
    return false;
  });
}

// 保留字符串位置，避免把注释、普通标志或动态拼接当成静态路径。
function stringLiterals(text) {
  const literals = [];
  const masked = text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g, (value, index) => {
    if (!value.startsWith("/")) {
      if (!(value.startsWith("`") && value.includes("${"))) {
        try {
          const decoded = value.includes("\\") ? new vm.Script(value).runInNewContext(Object.create(null), { timeout: 100, contextCodeGeneration: { strings: false, wasm: false } }) : value.slice(1, -1);
          literals.push({ value: decoded, index, end: index + value.length });
        } catch (_) { /* JS 语法检查统一报告非法字面量。 */ }
      }
      return " ".repeat(value.length);
    }
    return value.replace(/[^\r\n]/g, " ");
  });
  return { literals, masked };
}

function checkProject(root = ROOT, options = {}) {
  root = path.resolve(root);
  const errors = [];
  if (options.enforceSourceLimit !== undefined && typeof options.enforceSourceLimit !== "boolean") errors.push("enforceSourceLimit 必须为布尔值");
  const enforceSourceLimit = options.enforceSourceLimit === true;
  const files = [];
  const relative = (file) => path.relative(root, file).replace(/\\/g, "/");
  const validPath = (value) => typeof value === "string" && /^[\w-]+(?:\/[\w-]+)*$/.test(value);
  const inside = (file, directory) => file === directory || file.startsWith(directory + path.sep);
  function walk(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) { errors.push("包目录不允许符号链接：" + relative(file)); continue; }
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile()) files.push(file);
    }
  }
  walk(root);
  const sourceFileCount = files.length;
  if (enforceSourceLimit && sourceFileCount > SOURCE_FILE_LIMIT) errors.push("预览源码文件数超过 " + SOURCE_FILE_LIMIT + "：" + sourceFileCount + "（包含隐藏文件和 packOptions.ignore 排除文件）");
  const fileSet = new Set(files);
  const json = new Map();
  const source = new Map();
  const scripts = new Map();
  for (const file of files) {
    if (!/[.](?:js|json|wxml|wxss)$/.test(file)) continue;
    const text = fs.readFileSync(file, "utf8");
    source.set(file, text);
    if (file.endsWith(".json")) {
      try { json.set(file, JSON.parse(text)); }
      catch (error) { errors.push(relative(file) + "：JSON 解析失败：" + error.message); }
    }
    if (file.endsWith(".js")) {
      if (relative(file).startsWith("tests/")) {
        try { new vm.Script(text, { filename: file }); }
        catch (error) { errors.push(relative(file) + "：JS 语法错误：" + error.message); }
      } else {
        errors.push(...checkJavaScript(text, relative(file)));
        scripts.set(file, stringLiterals(text));
      }
    }
  }
  const app = json.get(path.join(root, "app.json")) || {};
  const project = json.get(path.join(root, "project.config.json")) || {};
  if (project.compileType !== "miniprogram") errors.push("compileType 必须为 miniprogram");
  if (typeof project.miniprogramRoot !== "string" || path.resolve(root, project.miniprogramRoot) !== root) errors.push("miniprogramRoot 未指向客户端根目录");
  if (app.lazyCodeLoading !== "requiredComponents") errors.push("lazyCodeLoading 必须为 requiredComponents");
  const mainPages = Array.isArray(app.pages) ? app.pages : [];
  if (!mainPages.length || new Set(mainPages).size !== mainPages.length) errors.push("pages 声明为空或重复");
  const subpackages = [];
  const declarations = app.subPackages === undefined ? (app.subpackages || []) : app.subPackages;
  if (app.subPackages !== undefined && app.subpackages !== undefined) errors.push("subPackages 与 subpackages 不可同时声明");
  if (!Array.isArray(declarations)) errors.push("subPackages 必须为数组");
  const names = new Set();
  for (const pack of Array.isArray(declarations) ? declarations : []) {
    if (!pack || !validPath(pack.root)) { errors.push("无效 subPackages root（不允许 ../ 或空路径）：" + JSON.stringify(pack)); continue; }
    if (pack.independent === true) errors.push("不允许 independent:true 分包：" + pack.root);
    if (pack.independent !== undefined && typeof pack.independent !== "boolean") errors.push("independent 必须为布尔值：" + pack.root);
    const name = pack.name === undefined ? pack.root : pack.name;
    if (typeof name !== "string" || !name || names.has(name)) errors.push("无效或重复 subPackages name：" + name);
    names.add(name);
    if (subpackages.some((other) => pack.root === other.root || pack.root.startsWith(other.root + "/") || other.root.startsWith(pack.root + "/"))) errors.push("subPackages root 不可重叠：" + pack.root);
    const pages = Array.isArray(pack.pages) ? pack.pages : [];
    if (!pages.length || new Set(pages).size !== pages.length) errors.push("分包 pages 声明为空或重复：" + pack.root);
    if (!fs.existsSync(path.join(root, pack.root)) || !fs.statSync(path.join(root, pack.root)).isDirectory()) errors.push("分包 root 目录不存在：" + pack.root);
    subpackages.push({ name, root: pack.root, bytes: 0, pages });
  }
  const owner = (file) => subpackages.find((pack) => inside(file, path.join(root, pack.root)));
  const allPages = mainPages.concat(subpackages.flatMap((pack) => pack.pages.filter(validPath).map((page) => pack.root + "/" + page)));
  const pageSet = new Set(allPages);
  if (pageSet.size !== allPages.length) errors.push("主包与分包页面声明重复");
  for (const [prefix, pages] of [["", mainPages], ...subpackages.map((pack) => [pack.root + "/", pack.pages])]) {
    for (const page of pages) {
      if (!validPath(page)) { errors.push("无效 pages 路径：" + prefix + page); continue; }
      const full = prefix + page;
      if (!prefix && owner(path.join(root, full))) errors.push("主包 pages 不可位于分包 root：" + full);
      for (const extension of REQUIRED_PAGE_EXTENSIONS) if (!fileSet.has(path.join(root, full + extension))) errors.push("页面缺少真实文件：" + full + extension);
    }
  }

  const ignore = (project.packOptions || {}).ignore || [];
  if (!Array.isArray(ignore)) errors.push("packOptions.ignore 必须为数组");
  const rules = Array.isArray(ignore) ? ignore : [];
  if (!rules.some((rule) => rule && rule.type === "folder" && String(rule.value).replace(/^\.\//, "").replace(/\/$/, "") === "tests")) errors.push("packOptions.ignore 必须明确排除 tests 目录");
  for (const rule of rules) {
    if (!rule || !["folder", "file", "suffix", "prefix"].includes(rule.type) || typeof rule.value !== "string") errors.push("当前静态包体核算不支持此 ignore 规则：" + JSON.stringify(rule));
  }
  const includes = (project.packOptions || {}).include || [];
  if (!Array.isArray(includes) || includes.length) errors.push("当前静态包体核算不支持非空 packOptions.include");
  const packaged = files.filter((file) => !relative(file).startsWith("tests/") && !isIgnored(relative(file), rules));
  const packagedSet = new Set(packaged);

  function referenceTarget(from, reference) {
    if (typeof reference !== "string" || !reference || reference.includes("{{")) return;
    if (/^(?:[a-z][\w+.-]*:|\/\/|#)/i.test(reference)) return;
    const clean = reference.split(/[?#]/)[0];
    const target = clean.startsWith("/") ? path.resolve(root, "." + clean) : path.resolve(path.dirname(from), clean);
    if (!inside(target, root)) { errors.push(relative(from) + "：引用越出小程序根目录：" + reference); return; }
    return target;
  }
  function checkOwnership(from, target, reference) {
    const fromPack = owner(from);
    const toPack = owner(target);
    if (toPack && toPack !== fromPack) {
      errors.push(relative(from) + "：" + (fromPack ? "不可引用其他分包" : "主包不可引用分包") + "：" + reference);
    }
  }
  function localReference(from, reference, extensions) {
    const target = referenceTarget(from, reference);
    if (!target) return;
    checkOwnership(from, target, reference);
    const found = extensions.map((extension) => target + extension).find((file) => fileSet.has(file));
    if (!found) errors.push(relative(from) + "：引用文件不存在：" + reference);
    else if (!packagedSet.has(found)) errors.push(relative(from) + "：引用文件被 packOptions.ignore 排除：" + reference);
    return found;
  }
  function navigationReference(from, reference) {
    if (typeof reference !== "string" || reference.includes("{{") || /^(?:[a-z][\w+.-]*:|\/\/)/i.test(reference)) return;
    const target = referenceTarget(from, reference);
    if (target && !pageSet.has(relative(target))) errors.push(relative(from) + "：页面导航未声明：" + reference);
    // 页面导航可以跨包；代码、模板和资源引用不可以。
  }
  const dependencies = new Map();
  for (const [file, script] of scripts) {
    if (!packagedSet.has(file)) continue;
    const refs = [];
    for (const literal of script.literals) {
      const before = script.masked.slice(0, literal.index);
      const after = script.masked.slice(literal.end);
      if (/\brequire\s*\(\s*$/.test(before) && /^\s*\)/.test(after)) {
        if (literal.value.startsWith(".") || literal.value.startsWith("/")) {
          const target = localReference(file, literal.value, ["", ".js", "/index.js", ".json"]);
          if (target) refs.push(target);
        } else errors.push("客户端不支持外部 require：" + literal.value);
        continue;
      }
      if (typeof literal.value !== "string" || !/^(?:\/[^/]|\.\.?\/)/.test(literal.value) || /\+\s*$/.test(before) || /^\s*\+/.test(after)) continue;
      const clean = literal.value.split(/[?#]/)[0];
      const isResource = /\.[\w]+$/.test(clean);
      if (!isResource && (pageSet.has(clean.replace(/^\//, "")) || /\/pages\/[\w/-]+$/.test(clean) || /\burl\s*:\s*$/.test(before))) navigationReference(file, literal.value);
      else localReference(file, literal.value, ["", ".js", "/index.js", ".json"]);
    }
    dependencies.set(file, refs);
  }

  // 注入 Page/Component dispatcher，只读取注册对象，不调用 handler 或生命周期。
  function discoverHandlers(entry) {
    const handlers = new Set();
    const cache = new Map();
    let executing;
    let registrations = 0;
    function dispatch(options) {
      if (executing !== entry) return;
      registrations++;
      if (!options || typeof options !== "object") throw new Error("页面注册对象无效");
      for (const [name, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(options))) {
        if (typeof descriptor.value === "function") handlers.add(name);
      }
      const methods = Object.getOwnPropertyDescriptor(options, "methods");
      if (methods && methods.value && typeof methods.value === "object") {
        for (const [name, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(methods.value))) if (typeof descriptor.value === "function") handlers.add(name);
      }
    }
    const context = vm.createContext({ Page: dispatch, Component: dispatch, App() {}, wx: {}, getApp: () => ({ globalData: {} }), getCurrentPages: () => [] }, { codeGeneration: { strings: false, wasm: false } });
    function load(file) {
      if (cache.has(file)) return cache.get(file).exports;
      if (!packagedSet.has(file)) throw new Error("依赖未打包：" + relative(file));
      if (file.endsWith(".json")) return json.get(file);
      if (!source.has(file) || !file.endsWith(".js")) throw new Error("不支持的 JS 依赖：" + relative(file));
      const module = vm.runInContext("({ exports: {} })", context);
      cache.set(file, module);
      const requireLocal = (reference) => {
        if (typeof reference !== "string" || !/^(?:\.|\/)/.test(reference)) throw new Error("只支持本地 require：" + reference);
        const target = referenceTarget(file, reference);
        const resolved = target && ["", ".js", "/index.js", ".json"].map((extension) => target + extension).find((candidate) => fileSet.has(candidate));
        if (!resolved || !(dependencies.get(file) || []).includes(resolved)) throw new Error("未解析的静态 require：" + reference);
        return load(resolved);
      };
      context.__module = module;
      context.__require = requireLocal;
      const previous = executing;
      executing = file;
      try {
        new vm.Script("(function(module, exports, require) {\n" + source.get(file) + "\n})(__module, __module.exports, __require);", { filename: relative(file) }).runInContext(context, { timeout: 1000 });
      } finally { executing = previous; }
      return module.exports;
    }
    try {
      load(entry);
      if (registrations !== 1) throw new Error("页面必须恰好注册一次 Page/Component：" + registrations);
    }
    catch (error) { errors.push(relative(entry) + "：handler dispatcher 无法解析页面及工厂依赖：" + error.message); }
    return handlers;
  }

  const included = new Set();
  const markupFiles = files.filter((file) => file.endsWith(".wxml") && packagedSet.has(file));
  const includeTargets = new Map();
  for (const file of markupFiles) {
    const text = source.get(file).replace(/<!--[\s\S]*?-->/g, "");
    const targets = new Map();
    for (const match of text.matchAll(/<\s*(include|import)\b[^>]*\bsrc\s*=\s*(["'])(.*?)\2[^>]*>/g)) {
      const target = localReference(file, match[3], [""]);
      if (target) { targets.set(match[3], target); included.add(target); }
    }
    includeTargets.set(file, targets);
    for (const match of text.matchAll(/<\s*([\w:-]+)\b[^>]*>/g)) {
      if (["include", "import"].includes(match[1])) continue;
      for (const attribute of match[0].matchAll(/\b(src|url)\s*=\s*(["'])(.*?)\2/g)) {
        if (attribute[1] === "url" && match[1] === "navigator") navigationReference(file, attribute[3]);
        else localReference(file, attribute[3], [""]);
      }
    }
  }
  function expandWxml(file, visiting = new Set()) {
    if (visiting.has(file)) { errors.push(relative(file) + "：WXML include/import 循环引用"); return ""; }
    const next = new Set(visiting).add(file);
    return (source.get(file) || "").replace(/<!--[\s\S]*?-->/g, "").replace(/<\s*(include|import)\b[^>]*\bsrc\s*=\s*(["'])(.*?)\2[^>]*\/?>(?:\s*<\/\1\s*>)?/g, (tag, kind, quote, reference) => {
      const target = (includeTargets.get(file) || new Map()).get(reference);
      return target ? expandWxml(target, next) : "";
    });
  }
  for (const file of markupFiles) {
    const route = relative(file).slice(0, -5);
    const entry = file.slice(0, -5) + ".js";
    const component = json.get(file.slice(0, -5) + ".json");
    const isPage = route.startsWith("pages/") || owner(file) && route.slice(owner(file).root.length + 1).startsWith("pages/") || /\bPage\s*\(/.test(withoutLiterals(source.get(entry) || ""));
    if (isPage && !pageSet.has(route) && !(component && component.component)) errors.push("真实页面未在 pages/subPackages 声明：" + route);
    if (source.has(entry) || !included.has(file) || pageSet.has(route)) {
      errors.push(...checkWxml(expandWxml(file), relative(file), source.has(entry) ? discoverHandlers(entry) : new Set()));
    }
  }
  for (const [file, value] of json) {
    if (!packagedSet.has(file) || !value || !value.usingComponents) continue;
    for (const reference of Object.values(value.usingComponents)) {
      if (typeof reference !== "string" || !reference) { errors.push("usingComponents 引用无效：" + relative(file)); continue; }
      if (/^(?:plugin|dynamicLib):/.test(reference)) continue;
      const target = referenceTarget(file, reference);
      for (const extension of EXTENSIONS) {
        if (extension !== ".wxss" || target && fileSet.has(target + extension)) localReference(file, reference, [extension]);
      }
      if (target && !(json.get(target + ".json") || {}).component) errors.push("usingComponents 目标未声明 component:true：" + reference);
    }
  }
  for (const [file, text] of source) {
    if (!packagedSet.has(file) || !file.endsWith(".wxss")) continue;
    const styles = text.replace(/\/\*[\s\S]*?\*\//g, "");
    for (const match of styles.matchAll(/@import\s+["']([^"']+)["']/g)) localReference(file, match[1], [""]);
    for (const match of styles.matchAll(/url\(\s*["']?([^\s)"']+)/g)) localReference(file, match[1], [""]);
  }
  if (app.sitemapLocation) localReference(path.join(root, "app.json"), app.sitemapLocation, [""]);
  for (const page of allPages.filter(validPath)) for (const extension of EXTENSIONS) {
    const file = path.join(root, page + extension);
    if (fileSet.has(file) && !packagedSet.has(file)) errors.push("页面文件被 packOptions.ignore 排除：" + page + extension);
  }

  const mainFiles = packaged.filter((file) => !owner(file));
  const packageBytes = mainFiles.reduce((sum, file) => sum + fs.statSync(file).size, 0);
  for (const pack of subpackages) {
    pack.bytes = packaged.filter((file) => owner(file) === pack).reduce((sum, file) => sum + fs.statSync(file).size, 0);
    if (pack.bytes > MAIN_PACKAGE_LIMIT) errors.push("分包 " + pack.root + " 静态包体超过 2 MiB：" + pack.bytes + " bytes");
  }
  const totalPackageBytes = packaged.reduce((sum, file) => sum + fs.statSync(file).size, 0);
  if (packageBytes > MAIN_PACKAGE_LIMIT) errors.push("主包静态包体超过 2 MiB：" + packageBytes + " bytes");
  if (totalPackageBytes > TOTAL_PACKAGE_LIMIT) errors.push("总静态包体超过 20 MiB：" + totalPackageBytes + " bytes");

  const imageCoverage = { assets: 0, covers: 0, originals: 0 };
  const mappingFile = path.join(root, "generated/packaged-assets.js");
  if (fileSet.has(mappingFile)) {
    try {
      const context = vm.createContext({}, { codeGeneration: { strings: false, wasm: false } });
      const mapping = new vm.Script("const module = { exports: {} };\n" + source.get(mappingFile) + "\nmodule.exports;", { filename: relative(mappingFile) }).runInContext(context, { timeout: 1000 });
      const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
      const validHash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
      const object = (value) => value && typeof value === "object" && !Array.isArray(value);
      if (!object(mapping) || mapping.schemaVersion !== 1 || !object(mapping.assets) || !object(mapping.covers) || !object(mapping.packages)) throw new Error("映射必须包含 schemaVersion:1、assets、covers、packages 对象");
      if (!packagedSet.has(mappingFile)) errors.push("packaged-assets 映射文件未打包");
      if (!validHash(mapping.sourceHash)) errors.push("packaged-assets sourceHash 无效");
      const has = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
      const grouped = has(mapping, "groups");
      const themePackages = new Map();
      const matchesPages = (pages, declared) => Array.isArray(pages)
        ? JSON.stringify(pages) === JSON.stringify(declared.pages)
        : Number.isSafeInteger(pages) && pages > 0 && pages === declared.pages.length;
      if (grouped) {
        if (!object(mapping.groups)) throw new Error("packaged-assets groups 必须为对象");
        const memberships = new Map();
        const declaredGroups = new Map();
        for (const [gid, group] of Object.entries(mapping.groups)) {
          const declared = subpackages.find((entry) => entry.name === gid && object(group) && entry.root === group.root);
          if (!object(group) || !declared || !matchesPages(group.pages, declared)) errors.push("packaged-assets groups 与 subPackages 不一致：" + gid);
          else declaredGroups.set(gid, declared);
          if (!object(group) || !Array.isArray(group.themeIds) || !group.themeIds.length) {
            errors.push("packaged-assets group themeIds 必须为非空数组：" + gid);
            continue;
          }
          for (const tid of group.themeIds) {
            if (typeof tid !== "string" || !tid) { errors.push("packaged-assets group themeId 无效：" + gid); continue; }
            if (!memberships.has(tid)) memberships.set(tid, []);
            memberships.get(tid).push(gid);
          }
        }
        for (const declared of subpackages) {
          if (declaredGroups.get(declared.name) !== declared) errors.push("packaged-assets 缺少或错配分组映射：" + declared.name);
        }
        const themes = new Set([...memberships.keys(), ...Object.keys(mapping.packages)]);
        for (const tid of themes) {
          const groups = memberships.get(tid) || [];
          if (groups.length !== 1) errors.push("packaged-assets 主题必须属于唯一声明分组：" + tid);
          const gid = groups[0];
          const group = gid !== undefined && mapping.groups[gid];
          const declared = declaredGroups.get(gid);
          const pack = has(mapping.packages, tid) && mapping.packages[tid];
          if (!object(pack) || groups.length !== 1 || !declared || pack.name !== gid || pack.root !== declared.root || !matchesPages(pack.pages, declared) || JSON.stringify(pack.pages) !== JSON.stringify(group.pages)) {
            errors.push("packaged-assets packages 与 subPackages 不一致（分组成员/root/name/pages）：" + tid);
          } else themePackages.set(tid, declared);
          if (!has(mapping.packages, tid)) errors.push("packaged-assets 缺少分包映射：" + tid);
          if (!has(mapping.covers, tid)) errors.push("packaged-assets 缺少封面映射：" + tid);
        }
      } else {
        for (const [tid, pack] of Object.entries(mapping.packages)) {
          const declared = subpackages.find((entry) => entry.name === tid);
          if (!object(pack) || !declared || pack.root !== declared.root || !Array.isArray(pack.pages) || JSON.stringify(pack.pages) !== JSON.stringify(declared.pages)) errors.push("packaged-assets packages 与 subPackages 不一致：" + tid);
          else themePackages.set(tid, declared);
        }
        for (const pack of subpackages) {
          if (!has(mapping.packages, pack.name)) errors.push("packaged-assets 缺少分包映射：" + pack.name);
          if (!has(mapping.covers, pack.name)) errors.push("packaged-assets 缺少封面映射：" + pack.name);
        }
      }
      const mapped = new Set();
      function projected(reference) {
        if (typeof reference !== "string" || !/^[\w-]+(?:\/[\w-]+)*\.jpg$/i.test(reference)) { errors.push("packaged-assets JPEG path 无效：" + reference); return; }
        const file = path.join(root, reference);
        if (!packagedSet.has(file)) { errors.push("packaged-assets JPEG 不存在或未打包：" + reference); return; }
        if (mapped.has(reference)) errors.push("packaged-assets JPEG 映射重复：" + reference);
        mapped.add(reference);
        return file;
      }
      const originalRoot = path.dirname(root);
      const manifestFile = path.join(originalRoot, "manifest.json");
      const hasManifest = fs.existsSync(manifestFile) && fs.statSync(manifestFile).isFile();
      if (root === ROOT && !hasManifest) errors.push("原始 manifest.json 不存在");
      let manifest;
      if (hasManifest) {
        const bytes = fs.readFileSync(manifestFile);
        if (hash(bytes) !== mapping.sourceHash) errors.push("packaged-assets sourceHash 与原始 manifest.json 不一致");
        manifest = JSON.parse(bytes);
      }
      for (const [asset, item] of Object.entries(mapping.assets)) {
        if (!object(item)) { errors.push("packaged-assets asset 对象无效：" + asset); continue; }
        const file = projected(item.path);
        if (!Number.isSafeInteger(item.bytes) || item.bytes <= 0 || !validHash(item.hash) || !validHash(item.sourceHash)) errors.push("packaged-assets bytes/hash/sourceHash 无效：" + asset);
        const pack = themePackages.get(item.themeId);
        if (!pack || !file || owner(file) !== pack) errors.push("packaged-assets asset 未映射到声明的主题分包（不可跨分组）：" + asset);
        if (file) {
          const bytes = fs.readFileSync(file);
          if (bytes.length !== item.bytes) errors.push("packaged-assets JPEG bytes 不一致：" + item.path);
          if (hash(bytes) !== item.hash) errors.push("packaged-assets JPEG hash 不一致：" + item.path);
          imageCoverage.assets++;
        }
        if (!/^[\w-]+(?:\/[\w-]+)*\.webp$/i.test(asset)) { errors.push("packaged-assets 原始 WebP 路径无效：" + asset); continue; }
        const original = path.join(originalRoot, asset);
        if (fs.existsSync(original) && fs.statSync(original).isFile()) {
          if (hash(fs.readFileSync(original)) !== item.sourceHash) errors.push("packaged-assets sourceHash 与原始 WebP 不一致：" + asset);
          imageCoverage.originals++;
        } else if (root === ROOT || hasManifest) errors.push("packaged-assets 原始 WebP 不存在：" + asset);
      }
      for (const [tid, cover] of Object.entries(mapping.covers)) {
        const file = projected(cover);
        if (!themePackages.has(tid)) errors.push("packaged-assets cover 主题未声明或分组映射无效：" + tid);
        if (file) {
          if (owner(file)) errors.push("packaged-assets 封面必须属于主包：" + cover);
          imageCoverage.covers++;
        }
      }
      for (const file of packaged) if (/\.jpe?g$/i.test(file) && !mapped.has(relative(file))) errors.push("实际打包 JPEG 缺少 packaged-assets 映射：" + relative(file));
      if (manifest && Array.isArray(manifest.themes)) {
        const expected = new Set();
        for (const theme of manifest.themes) {
          if (!mapping.packages[theme.id] || !mapping.covers[theme.id]) errors.push("packaged-assets 缺少原始主题映射：" + theme.id);
          for (const page of theme.pages || []) {
            expected.add(page.img);
            if (!mapping.assets[page.img] || mapping.assets[page.img].themeId !== theme.id) errors.push("packaged-assets 缺少或错配原始关卡：" + page.img);
          }
        }
        for (const asset of Object.keys(mapping.assets)) if (!expected.has(asset)) errors.push("packaged-assets 出现非原始关卡：" + asset);
      }
    } catch (error) { errors.push("packaged-assets 映射校验失败：" + error.message); }
  } else if (root === ROOT) errors.push("generated/packaged-assets.js 不存在");

  return { errors, pages: mainPages, mainPages, allPages, packageBytes, totalPackageBytes, subpackages, packagedFiles: mainFiles.map(relative), totalPackagedFiles: packaged.map(relative), checkedFiles: files.length, sourceFileCount, sourceFileLimit: SOURCE_FILE_LIMIT, enforceSourceLimit, checkedWxmlFiles: markupFiles.length, imageCoverage };
}

function resolveCliOptions(args = []) {
  let directory;
  let preview = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--preview" && !preview) preview = true;
    else if (arg === "--directory" && directory === undefined) {
      directory = args[++index];
      if (typeof directory !== "string" || !path.isAbsolute(directory)) throw new Error("--directory 必须指定绝对路径");
    } else throw new Error("未知或重复命令行参数：" + arg);
  }
  if (directory !== undefined) return { root: path.resolve(directory), options: { enforceSourceLimit: preview } };
  const release = path.resolve(ROOT, "../wechat-release");
  if (fs.existsSync(release) && fs.statSync(release).isDirectory()) return { root: release, options: { enforceSourceLimit: true } };
  return { root: ROOT, options: { enforceSourceLimit: preview } };
}

module.exports = { checkProject, checkJavaScript, checkWxml, isIgnored, resolveCliOptions, SOURCE_FILE_LIMIT, MAIN_PACKAGE_LIMIT, TOTAL_PACKAGE_LIMIT };
if (require.main === module) {
  try {
    const { root, options } = resolveCliOptions(process.argv.slice(2));
    const result = checkProject(root, options);
    console.log("检查目录：" + root);
    console.log(result.enforceSourceLimit
      ? "预览源码文件数：" + result.sourceFileCount + " / " + result.sourceFileLimit + "（不使用 packOptions.ignore 扣减）"
      : "提醒：未强制预览源码 " + result.sourceFileLimit + " 文件上限；当前 " + result.sourceFileCount + " 个文件，使用 --preview 启用检查。");
    if (result.errors.length) {
      result.errors.forEach((error) => console.error(error));
      process.exitCode = 1;
    } else {
      console.log("小程序静态检查通过：主包 " + result.mainPages.length + " 页，" + result.subpackages.length + " 个普通分包，全部 " + result.allPages.length + " 页，" + result.checkedWxmlFiles + " 个 WXML，" + result.checkedFiles + " 个文件；主包 " + result.packageBytes + " bytes，总包 " + result.totalPackageBytes + " bytes（各包上限 " + MAIN_PACKAGE_LIMIT + "，总上限 " + TOTAL_PACKAGE_LIMIT + "）");
      console.log("映射覆盖：" + result.imageCoverage.assets + " 个关卡 JPEG，" + result.imageCoverage.covers + " 个封面，" + result.imageCoverage.originals + " 个原始 WebP；校验字节数与 SHA-256，不验证 JPEG 解码或编码参数。");
      console.log("仅检查源码语法、dispatcher 注册 handler、静态引用与配置事实；不是微信 compiler，不代表模拟器或真机已通过；动态导航和动态资源路径不作静态推断。");
    }
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
