"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const {createHash} = require("node:crypto");
const {spawnSync} = require("node:child_process");
const Core = require("../shared/puzzle-core.js");
const {inlineHtml} = require("../tools/sync-core.js");
const root = path.resolve(__dirname,"..");
const snapshot = fs.readFileSync(path.join(__dirname,"fixtures/web-before.html"),"utf8");
const html = fs.readFileSync(path.join(root,"index.html"),"utf8");
const source = fs.readFileSync(path.join(root,"shared/puzzle-core.js"),"utf8");
const syncSource = fs.readFileSync(path.join(root,"tools/sync-core.js"),"utf8");
const plain = value => JSON.parse(JSON.stringify(value));
const equal = (actual,expected,message) => assert.deepEqual(plain(actual),plain(expected),message);

// 只抽取声明，不执行页面 IIFE、事件绑定、清单加载或 UI 初始化。
function scan(text,start,visit){
  let quote=null, line=false, block=false;
  for(let i=start;i<text.length;i++){
    const ch=text[i], next=text[i+1];
    if(line){ if(ch==="\n") line=false; continue; }
    if(block){ if(ch==="*" && next==="/"){ block=false; i++; } continue; }
    if(quote){
      if(ch==="\\"){ i++; continue; }
      if(ch===quote){ quote=null; if(visit(i,ch,true)===false) return i; }
      continue;
    }
    if(ch==="/" && next==="/"){ line=true; i++; continue; }
    if(ch==="/" && next==="*"){ block=true; i++; continue; }
    if(ch==='"' || ch==="'" || ch==="`"){ quote=ch; visit(i,ch,false); continue; }
    if(visit(i,ch,false)===false) return i;
  }
  throw new Error("扫描未找到结束位置");
}
function functionRange(text,name){
  const start=text.indexOf("  function "+name+"(");
  assert.notEqual(start,-1,"缺少原函数："+name);
  const open=text.indexOf("{",start);
  let depth=0;
  const end=scan(text,open,(i,ch,quoted) => {
    if(quoted) return;
    if(ch==="{") depth++;
    if(ch==="}" && --depth===0) return false;
  })+1;
  return {start,end,code:text.slice(start,end)};
}
function strings(text){
  const result=[];
  let start;
  scan(text+"\n\0",0,(i,ch,quoted) => {
    if(ch==="\0") return false;
    if(ch==='"' || ch==="'" || ch==="`"){
      if(quoted) result.push(text.slice(start,i+1));
      else start=i;
    }
  });
  return result;
}
const names=["defaultProg","rcOf","posOf","shuffle","isSolved","fitBoard","adaptiveGrid",
  "joined","computeGroups","countJoined","tryMove","hint","starsFor","themeProg","win",
  "startPage","render","seamWith","attachDrag","onMove","onUp"];
function declarations(text){ return names.map(name => functionRange(text,name).code).join("\n"); }
function constantsOf(text){
  const match=text.match(/  var SEAM = [\s\S]*?\n\n  \/\/ ---------- 音效/);
  assert.ok(match,"缺少网页实际规则常量");
  return match[0].split("\n\n  // ---------- 音效")[0];
}
const ruleMappings=[
  ["SEAM","seam","2"], ["DEFAULT_IMG_ASPECT","defaultAspect","805/1200"],
  ["MIN_PIECE_W","minPieceWidth","45"], ["MIN_PIECE_H","minPieceHeight","50"],
  ["MIN_GRID","minGrid","3"]
];
function maskRuleMappings(text){
  for(const [name,key,value] of ruleMappings){
    text=text.replace(new RegExp("(  var "+name+"\\s*= )PuzzleCore\\.RULES\\."+key+"(?=;)"),(_,prefix) => prefix+value);
  }
  return text.replaceAll("Math.abs(dx)>PuzzleCore.RULES.dragThreshold","Math.abs(dx)>3")
    .replaceAll("Math.abs(dy)>PuzzleCore.RULES.dragThreshold","Math.abs(dy)>3");
}
const config=snapshot.slice(snapshot.indexOf("  var CLASSIC_PAGES"),snapshot.indexOf("  // 部署到 Vercel 后读取真实"));
const configContext=vm.createContext({});
vm.runInContext(config,configContext);
const themes=plain(configContext.THEMES);
const grids=[...new Map(themes.flatMap(theme => theme.pages).map(page => [page.c+","+page.r,[page.c,page.r]])).values()];
for(let c=3;c<=9;c++) for(let r=3;r<=12;r++) grids.push([c,r]);

function rng(seed){
  return () => { seed=(Math.imul(seed,1664525)+1013904223)>>>0; return seed/4294967296; };
}
function harness(text,core=Core){
  text=text.replace(/<script>\n\/\/ PUZZLE_CORE_START[\s\S]*?\/\/ PUZZLE_CORE_END\n<\/script>\n/,"");
  const events=[], timers=[], elements=new Map();
  function element(id){
    const classes=new Set(), style={setProperty(key,value){ this[key]=value; }};
    const el={id,style,dataset:{},children:[],classes,
      classList:{
        add(value){ classes.add(value); events.push(["add",id,value]); },
        remove(value){ classes.delete(value); events.push(["remove",id,value]); },
        contains(value){ return classes.has(value); },
        toggle(value,on){ if(on) classes.add(value); else classes.delete(value); }
      },
      appendChild(child){ el.children.push(child); },
      addEventListener(){},
      get innerHTML(){ return el._html||""; },
      set innerHTML(value){ el._html=value; el.children=[]; }
    };
    let content="";
    Object.defineProperty(el,"textContent",{
      get(){ return content; }, set(value){ content=value; events.push(["text",id,value]); }
    });
    return el;
  }
  const $=id => { if(!elements.has(id)) elements.set(id,element(id)); return elements.get(id); };
  const boardEl=$("board");
  boardEl.parentElement={clientWidth:360,clientHeight:600};
  boardEl.clientWidth=360; boardEl.clientHeight=600;
  boardEl.offsetLeft=0; boardEl.offsetTop=0;
  const context=vm.createContext({
    PuzzleCore:core, Math:Object.create(Math), cur:{}, boardEl, $,
    IMG_DIMS:{}, progress:core.defaultProgress(), combo:0, drag:null, fxOn:false,
    document:{
      createElement:() => element("piece"),
      querySelectorAll(selector){
        events.push(["query",selector]);
        return boardEl.children.filter(piece => piece.classes.has("hint"));
      }
    },
    window:{addEventListener(){},removeEventListener(){}},
    setTimeout(callback,delay){ timers.push({callback,delay}); events.push(["timeout",delay]); },
    pauseTimer(){ events.push(["pause"]); },
    saveProgress(progress){ events.push(["save",plain(progress)]); },
    Sound:Object.fromEntries(["pickup","unlock","drop","merge","win"].map(name => [name,(...args) => events.push(["sound",name,...args])])),
    confetti(){ events.push(["confetti"]); }, buzz(value){ events.push(["buzz",value]); },
    burst(...args){ events.push(["burst",...args]); }, comboBadge(...args){ events.push(["combo",...args]); },
    themeById(tid){ return themes.find(theme => theme.id===tid); },
    curTheme(){ return themes.find(theme => theme.id===context.cur.tid); },
    show(name){ events.push(["show",name]); },
    loadImage(img){ events.push(["load",img]); }, prefetchAhead(...args){ events.push(["prefetch",...args]); },
    startTimer(){ events.push(["timer"]); }, buildBoard(){ events.push(["build"]); }
  });
  vm.runInContext(constantsOf(text)+"\n"+declarations(text),context);
  const originalRender=context.render, originalWin=context.win;
  const originalCount=context.countJoined;
  context.countJoined=() => {
    const count=originalCount();
    events.push(["count",context.cur.moves,count]);
    return count;
  };
  context.render=() => { events.push(["render",context.cur.moves]); context.computeGroups(); };
  context.win=() => { events.push(["win",context.cur.moves]); context.cur.completed=true; };
  function reset(slots,c,r){
    context.cur={tid:themes[0].id,lv:1,c,r,n:c*r,slots:slots.slice(),moves:0,groups:[],groupId:[],
      img:themes[0].pages[0].img,cellW:60,cellH:70,completed:false};
    context.drag=null; context.combo=0; context.IMG_DIMS={};
    context.progress=core.defaultProgress();
    boardEl.children=Array.from({length:c*r},(_,i) => element(i));
    context.computeGroups(); events.length=0; timers.length=0;
  }
  return {context,events,timers,elements,$,reset,originalRender,originalWin};
}

function compareMove(oracle,web,slots,c,r,grp,dc,dr){
  oracle.reset(slots,c,r); web.reset(slots,c,r);
  const input=Object.freeze(slots.slice()), group=Object.freeze(grp.slice());
  const before=Core.countJoined(input,c,r);
  const result=Core.translateGroup(input,c,r,group,dc,dr);
  const expected=oracle.context.tryMove(grp,dc,dr);
  const actual=web.context.tryMove(grp,dc,dr);
  assert.equal(actual,expected);
  equal(web.events,oracle.events,"Web 移动副作用顺序");
  equal(web.context.cur,oracle.context.cur,"Web 移动状态");
  if(expected===undefined){
    assert.equal(result,null);
    equal(oracle.context.cur.slots,slots);
    assert.equal(oracle.events.length,0);
  }else{
    equal(result.slots,oracle.context.cur.slots);
    assert.equal(result.merged,expected);
    assert.equal(result.before,before);
    assert.equal(result.after,Core.countJoined(result.slots,c,r));
    assert.notEqual(result.slots,input);
    equal(result.slots.slice().sort((a,b) => a-b),slots.slice().sort((a,b) => a-b));
  }
  equal(input,slots); equal(group,grp);
  return result;
}

test("固定 API、规则与 CommonJS / 浏览器 IIFE 导出",() => {
  assert.equal(Core.VERSION,"1.0.0");
  equal(Core.RULES,{minPieceWidth:45,minPieceHeight:50,minGrid:3,defaultAspect:805/1200,seam:2,dragThreshold:3});
  equal(Object.keys(Core).sort(),["VERSION","RULES","rcOf","posOf","shuffle","isSolved","joined","computeGroups",
    "countJoined","translateGroup","hintPositions","starsFor","adaptiveGrid","fitSize","sliceRect","advanceProgress","defaultProgress"].sort());
  const browser=vm.createContext({}); vm.runInContext(source,browser);
  equal(Object.keys(browser),["PuzzleCore"]);
  equal(browser.PuzzleCore.RULES,Core.RULES);
  const common=vm.createContext({module:{exports:{}}}); vm.runInContext(source,common);
  assert.equal(common.module.exports.VERSION,Core.VERSION);
  assert.equal(common.PuzzleCore,undefined);
  equal(Core.defaultProgress(),{themes:{}});
  assert.notEqual(Core.defaultProgress().themes,Core.defaultProgress().themes);
});

test("10000 固定随机盘与操作对照 snapshot：真实网格、DFS、相对连块、置换与副作用",t => {
  const random=rng(0x8051200), oracle=harness(snapshot), web=harness(html);
  const coverage={legal:0,illegal:0,overlap:0,merged:0,split:0,multi:0,relative:0};
  for(let i=0;i<10000;i++){
    const [c,r]=grids[i%grids.length], n=c*r;
    const slots=Array.from({length:n},(_,p) => p);
    if(i%4===0) Core.shuffle(slots,random);
    else if(i%4===1){
      for(let k=0;k<1+Math.floor(random()*8);k++){
        const a=Math.floor(random()*n), b=Math.floor(random()*n);
        [slots[a],slots[b]]=[slots[b],slots[a]];
      }
    }else{
      const dx=1+Math.floor(random()*(c-1)), dy=Math.floor(random()*r);
      for(let p=0;p<n;p++) slots[p]=((Math.floor(p/c)+dy)%r)*c+(p%c+dx)%c;
    }
    oracle.reset(slots,c,r); web.reset(slots,c,r);
    const groups=Core.computeGroups(Object.freeze(slots.slice()),c,r);
    equal(groups,{groups:oracle.context.cur.groups,groupId:oracle.context.cur.groupId});
    equal(groups,{groups:web.context.cur.groups,groupId:web.context.cur.groupId});
    assert.equal(Core.countJoined(slots,c,r),oracle.context.countJoined());
    assert.equal(Core.isSolved(slots),oracle.context.isSolved(slots));
    const p=Math.floor(random()*n), q=Math.floor(random()*n);
    equal(Core.rcOf(p,c),oracle.context.rcOf(p));
    assert.equal(Core.posOf(Math.floor(p/c),p%c,c),oracle.context.posOf(Math.floor(p/c),p%c));
    for(const b of [p-c,p+c,p-1,p+1,q]){
      if(b>=0 && b<n) assert.equal(Core.joined(slots,c,p,b),oracle.context.joined(p,b));
    }
    oracle.events.length=0; web.events.length=0;
    oracle.context.hint(); web.context.hint();
    equal(web.events,oracle.events);
    equal(Core.hintPositions(slots),oracle.events.filter(event => event[0]==="add").map(event => event[1]));
    const grp=groups.groups[Math.floor(random()*groups.groups.length)];
    if(grp.length>1) coverage.multi++;
    if(grp.some(p => slots[p]!==p) && grp.length>1) coverage.relative++;
    let dc=Math.floor(random()*(2*c+1))-c, dr=Math.floor(random()*(2*r+1))-r;
    if(i%3===0){ dc=i%2 ? 1 : -1; dr=0; }
    const result=compareMove(oracle,web,slots,c,r,grp,dc,dr);
    if(result){
      coverage.legal++;
      if(result.merged) coverage.merged++;
      if(result.after<result.before) coverage.split++;
      if(grp.some(p => grp.includes(p+dr*c+dc))) coverage.overlap++;
    }else coverage.illegal++;
  }
  for(const [name,count] of Object.entries(coverage)) assert.ok(count>0,"未覆盖："+name);
  t.diagnostic("随机案例 10000；覆盖统计 "+JSON.stringify(coverage));
});

test("明确 DFS 次序、B-A 填 A-B 顺序、越界、零移与绝对正确碎片不锁定",() => {
  const oracle=harness(snapshot), web=harness(html);
  const solved=Array.from({length:9},(_,p) => p);
  equal(Core.computeGroups(solved,3,3).groups,[[0,1,2,5,8,7,6,4,3]]);
  assert.equal(Core.joined([2,3,0,1,4,5,6,7,8],3,0,1),false);
  assert.equal(Core.joined([2,3,0,1,4,5,6,7,8],3,1,0),false);
  const slots=[8,1,2,3,4,5,6,7,0], grp=Core.computeGroups(slots,3,3).groups.find(g => g.includes(1));
  assert.ok(grp.includes(4));
  // 人工组用于直接约束传入组顺序，不能把两侧差集按数值排序。
  const res=compareMove(oracle,web,solved,3,3,[3,0,1],1,0);
  equal(res.slots,[2,0,1,4,3,5,6,7,8]);
  const reversed=compareMove(oracle,web,solved,3,3,[0,3,1],1,0);
  equal(reversed.slots,[4,0,1,2,3,5,6,7,8]);
  compareMove(oracle,web,slots,3,3,grp,0,0);
  compareMove(oracle,web,slots,3,3,grp,3,0);
  compareMove(oracle,web,slots,3,3,grp,0,-3);
  const unlocked=compareMove(oracle,web,[0,2,1,3,5,4,6,8,7],3,3,[0,3,6],1,0);
  assert.ok(unlocked); assert.notEqual(unlocked.slots[0],0);
});

test("原地 shuffle 的随机调用次数、默认 Math.random 与固定随机等价",() => {
  const oracle=harness(snapshot), web=harness(html);
  for(let n=0;n<=108;n++){
    const a=Array.from({length:n},(_,p) => p), b=a.slice(), w=a.slice();
    const random=rng(n+1), values=Array.from({length:Math.max(0,n-1)},random);
    let x=0,y=0,z=0;
    assert.equal(Core.shuffle(a,() => values[x++]),a);
    oracle.context.Math.random=() => values[y++];
    assert.equal(oracle.context.shuffle(b),b);
    web.context.PuzzleCore={...Core,shuffle:array => Core.shuffle(array,() => values[z++])};
    assert.equal(web.context.shuffle(w),w);
    equal(a,b); equal(w,b);
    assert.equal(x,Math.max(0,n-1)); assert.equal(x,y); assert.equal(x,z);
  }
  const browser=vm.createContext({Math:Object.create(Math)}); vm.runInContext(source,browser);
  let calls=0; browser.Math.random=() => { calls++; return 0; };
  equal(browser.PuzzleCore.shuffle([0,1,2]),[1,2,0]); assert.equal(calls,2);
});

test("5000 尺寸差分：默认 grid 冷加载、独立封顶、fit 与 sliceRect 不取整",() => {
  const random=rng(0x45503), oracle=harness(snapshot), web=harness(html);
  const sizes=[[0,0],[0,600],[360,0],[1,1],[135,150],[359,599],[360,600],[768,1024],[1200,800],[405,600]];
  for(let i=0;i<5000;i++){
    const [c,r]=grids[i%grids.length];
    const [width,height]=i<sizes.length ? sizes[i] : [random()*1400,random()*1400];
    const dimensions=i%2 ? {w:1+random()*2000,h:1+random()*2000} : null;
    const aspect=dimensions ? dimensions.w/dimensions.h : Core.RULES.defaultAspect;
    for(const h of [oracle,web]){
      h.reset(Array.from({length:c*r},(_,p) => p),c,r);
      h.context.boardEl.parentElement={clientWidth:width,clientHeight:height};
      if(dimensions) h.context.IMG_DIMS[h.context.cur.img]=dimensions;
    }
    equal(Core.adaptiveGrid(c,r,width,height,dimensions ? aspect : undefined),oracle.context.adaptiveGrid(c,r));
    equal(web.context.adaptiveGrid(c,r),oracle.context.adaptiveGrid(c,r));
    assert.equal(web.context.fitBoard(),oracle.context.fitBoard());
    equal(web.context.boardEl.style,oracle.context.boardEl.style);
    if(width && height){
      const fitAspect=dimensions ? aspect : c/r;
      const fitted=Core.fitSize(width,height,fitAspect);
      assert.equal(fitted.width+"px",oracle.context.boardEl.style.width);
      assert.equal(fitted.height+"px",oracle.context.boardEl.style.height);
    }
    const imgW=dimensions ? dimensions.w : 805, imgH=dimensions ? dimensions.h : 1200;
    const p=Math.floor(random()*c*r), rect=Core.sliceRect(p,c,r,imgW,imgH);
    const rc=oracle.context.rcOf(p);
    equal(rect,{sx:rc.col*(imgW/c),sy:rc.row*(imgH/r),sw:imgW/c,sh:imgH/r});
  }
  equal(Core.adaptiveGrid(9,12,360,600),{c:8,r:10});
  equal(Core.adaptiveGrid(9,12,0,600),{c:9,r:12});
});

test("原 render 抽取对照：碎片样式、缝和裁切位置不变",() => {
  const oracle=harness(snapshot), web=harness(html), random=rng(0xface);
  function tree(el){ return {style:plain(el.style),className:el.className,dataset:plain(el.dataset),children:el.children.map(tree)}; }
  for(let i=0;i<60;i++){
    const [c,r]=grids[i%grids.length], slots=Core.shuffle(Array.from({length:c*r},(_,p) => p),random);
    oracle.reset(slots,c,r); web.reset(slots,c,r);
    oracle.originalRender(); web.originalRender();
    equal(tree(web.context.boardEl),tree(oracle.context.boardEl));
    for(let p=0;p<c*r;p++){
      const rect=Core.sliceRect(slots[p],c,r,360,600);
      assert.equal(oracle.context.boardEl.children[p].children[0].style.backgroundPosition,(-rect.sx)+"px "+(-rect.sy)+"px");
    }
  }
});

test("提示重复调用与重渲染后清理：保持 1100ms 动态查询时序",() => {
  const oracle=harness(snapshot), web=harness(html);
  for(const h of [oracle,web]){
    h.reset([2,0,1,3,4,5,6,7,8],3,3);
    h.context.hint(); h.context.hint();
    assert.equal(h.timers.length,2);
    equal(h.timers.map(timer => timer.delay),[1100,1100]);
    h.context.boardEl.children=h.context.boardEl.children.slice().reverse();
    h.context.boardEl.children[0].classList.add("hint");
    h.timers[0].callback(); h.timers[1].callback();
    assert.ok(h.context.boardEl.children.every(piece => !piece.classes.has("hint")));
  }
  equal(web.events,oracle.events);
  for(const h of [oracle,web]){
    h.reset(Array.from({length:9},(_,i) => i),3,3); h.context.hint();
    assert.equal(h.events.length,0); assert.equal(h.timers.length,0);
  }
});

test("拖拽 3px 阈值及正负半格/越界落点保持 Math.round 和原音效次序",() => {
  const oracle=harness(snapshot), web=harness(html);
  const ratios=[-3,-1.500001,-1.5,-1.499999,-0.500001,-0.5,-0.499999,0,0.499999,0.5,0.500001,1.5,3];
  for(const p of [0,4,8]) for(const x of ratios) for(const y of ratios){
    for(const h of [oracle,web]){
      h.reset([0,2,1,5,3,4,7,8,6],3,3);
      h.context.drag={grp:[p],startX:0,startY:0,moved:false};
      const event={clientX:x*60,clientY:y*70,preventDefault(){}};
      h.context.onMove(event); h.context.onUp(event);
    }
    equal(web.events,oracle.events); equal(web.context.cur,oracle.context.cur);
    assert.equal(web.context.combo,oracle.context.combo); assert.equal(web.context.drag,null);
  }
  for(const dx of [2.999,3,3.001,-3,-3.001]){
    for(const h of [oracle,web]){
      h.reset([1,0,2,3,4,5,6,7,8],3,3);
      h.context.drag={grp:[0],startX:0,startY:0,moved:false};
      h.context.onMove({clientX:dx,clientY:0,preventDefault(){}});
      assert.equal(h.context.drag.moved,Math.abs(dx)>3);
    }
  }
});

test("星级阈值与 10000 次进度差分：最高星、解锁末页+1、不可变与其他主题保留",t => {
  const oracle=harness(snapshot), web=harness(html), random=rng(0x57a25);
  for(let n=1;n<=108;n++) for(const moves of [0,n*1.5-0.0001,n*1.5,n*1.5+0.0001,n*2.5-0.0001,n*2.5,n*2.5+0.0001]){
    assert.equal(Core.starsFor(moves,n),oracle.context.starsFor(moves,n));
    assert.equal(web.context.starsFor(moves,n),oracle.context.starsFor(moves,n));
  }
  let progress={themes:{untouched:{unlocked:4,stars:{1:3},extra:"保留"}},extra:"保留顶层"};
  for(let i=0;i<10000;i++){
    const theme=themes[i%themes.length], lv=1+Math.floor(random()*theme.pages.length), n=49;
    const moves=Math.floor(random()*200), st=Core.starsFor(moves,n);
    const before=plain(progress), untouched=progress.themes.untouched;
    Object.freeze(progress); Object.freeze(progress.themes);
    if(progress.themes[theme.id]){
      Object.freeze(progress.themes[theme.id]); Object.freeze(progress.themes[theme.id].stars);
    }
    const next=Core.advanceProgress(progress,theme.id,lv,st);
    equal(progress,before); assert.notEqual(next,progress); assert.notEqual(next.themes,progress.themes);
    assert.equal(next.themes.untouched,untouched);
    for(const h of [oracle,web]){
      h.reset(Array.from({length:9},(_,p) => p),3,3);
      h.context.cur.tid=theme.id; h.context.cur.lv=lv; h.context.cur.moves=moves; h.context.cur.n=n;
      h.context.progress=plain(before);
      h.$("winStars").children=Array.from({length:3},() => ({style:{setProperty(){}}}));
      h.$("hudTime").textContent="1:23";
      const tp=h.context.themeProg(theme.id);
      h.events.length=0; h.originalWin();
      assert.equal(h.context.progress.themes[theme.id],tp,"Web 保持原 tp 引用");
    }
    equal(next,oracle.context.progress); equal(web.context.progress,oracle.context.progress);
    equal(web.events,oracle.events);
    for(const id of ["winCaption","winInfo","winNext","winNextFloat","winOverlay","winStars"]){
      equal(web.$(id),oracle.$(id));
    }
    progress=next;
  }
  const last=Core.advanceProgress(Core.defaultProgress(),"last",12,3);
  equal(last,{themes:{last:{unlocked:13,stars:{12:3}}}});
  equal(Core.advanceProgress(last,"last",12,1),last);
  t.diagnostic("进度差分 10000 次；星级阈值 756 例");
});

test("startPage 冷加载时先设图片和显示，再用默认 aspect 算 grid，之后不改网格",() => {
  const oracle=harness(snapshot), web=harness(html);
  for(const h of [oracle,web]){
    h.reset([],3,3); h.context.Math.random=rng(1);
    h.context.PuzzleCore={...Core,shuffle:array => Core.shuffle(array,h.context.Math.random)};
    h.context.startPage(themes[0].id,12);
    assert.equal(h.context.cur.img,themes[0].pages[11].img);
    assert.equal(h.context.cur.c,8); assert.equal(h.context.cur.r,10);
    assert.equal(h.events[0][0],"show");
    h.context.IMG_DIMS[h.context.cur.img]={w:1200,h:805};
    h.context.render();
    assert.equal(h.context.cur.c,8); assert.equal(h.context.cur.r,10);
  }
  equal(web.events,oracle.events); equal(web.context.cur,oracle.context.cur);
});

test("snapshot 样式、markup、全部字面字符串、fallback 和非玩法脚本逐字不变",() => {
  const region=/<script>\n\/\/ PUZZLE_CORE_START sha256:[a-f0-9]{64}\n[\s\S]*?\/\/ PUZZLE_CORE_END\n<\/script>\n/g;
  assert.equal([...html.matchAll(region)].length,1);
  const originalWeb=html.replace(region,"");
  const scripts=text => [...text.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match => match[1]);
  equal(scripts(originalWeb).length,1);
  assert.equal(originalWeb.replace(/<script>[\s\S]*?<\/script>/g,""),snapshot.replace(/<script>[\s\S]*?<\/script>/g,""));
  equal(strings(scripts(originalWeb)[0]),strings(scripts(snapshot)[0]));
  assert.equal(originalWeb.slice(originalWeb.indexOf("  var CLASSIC_PAGES"),originalWeb.indexOf("  // 合并后的缝隙宽度")),snapshot.slice(snapshot.indexOf("  var CLASSIC_PAGES"),snapshot.indexOf("  // 合并后的缝隙宽度")));
  const changed=["defaultProg","rcOf","posOf","shuffle","isSolved","fitBoard","adaptiveGrid","joined","computeGroups","countJoined","tryMove","hint","starsFor","win"];
  function mask(text){
    for(const name of changed){
      const {start,end}=functionRange(text,name);
      text=text.slice(0,start)+"  function "+name+"(){ /* 共享玩法 */ }"+text.slice(end);
    }
    return maskRuleMappings(text);
  }
  assert.equal(mask(originalWeb),mask(snapshot));
  const winBefore=functionRange(snapshot,"win").code, winAfter=functionRange(originalWeb,"win").code;
  assert.equal(winBefore.slice(winBefore.indexOf("    saveProgress")),winAfter.slice(winAfter.indexOf("    saveProgress")));
  for(const name of ["render","onMove","onUp","loadImage","prefetchAhead","openReader","updReaderCap","openChapter","buildThemeList"]){
    assert.equal(maskRuleMappings(functionRange(originalWeb,name).code),functionRange(snapshot,name).code);
  }
});

test("Web 规则映射直接读取 Core.RULES，harness 使用各自真实常量与 onMove",() => {
  const oracle=harness(snapshot), web=harness(html);
  for(const [name,key] of ruleMappings){
    const declaration=constantsOf(html).match(new RegExp("  var "+name+"\\s*= ([^;]+);"));
    assert.ok(declaration);
    assert.equal(declaration[1],"PuzzleCore.RULES."+key);
    assert.equal(web.context[name],Core.RULES[key]);
    assert.equal(web.context[name],oracle.context[name]);
  }
  const onMove=functionRange(html.replace(/<script>\n\/\/ PUZZLE_CORE_START[\s\S]*?\/\/ PUZZLE_CORE_END\n<\/script>\n/,""),"onMove").code;
  assert.ok(onMove.includes("if(Math.abs(dx)>PuzzleCore.RULES.dragThreshold||Math.abs(dy)>PuzzleCore.RULES.dragThreshold) drag.moved=true;"));
  assert.equal(maskRuleMappings(onMove),functionRange(snapshot,"onMove").code);
  const drift=harness(html.replace("var SEAM = PuzzleCore.RULES.seam;","var SEAM = 7;")
    .replace("var DEFAULT_IMG_ASPECT = PuzzleCore.RULES.defaultAspect;","var DEFAULT_IMG_ASPECT = 2;")
    .replaceAll("Math.abs(dx)>PuzzleCore.RULES.dragThreshold","Math.abs(dx)>10"));
  assert.equal(drift.context.SEAM,7);
  assert.equal(drift.context.DEFAULT_IMG_ASPECT,2);
  equal(drift.context.adaptiveGrid(9,12),Core.adaptiveGrid(9,12,360,600,2));
  drift.reset([1,0,2,3,4,5,6,7,8],3,3);
  drift.context.drag={grp:[0],startX:0,startY:0,moved:false};
  drift.context.onMove({clientX:4,clientY:0,preventDefault(){}});
  assert.equal(drift.context.drag.moved,false,"不能用 snapshot 阈值或 stub 掩盖 Web 漂移");
});

test("隔离注入不同 threshold/aspect/seam：Web 真 wrapper 与小程序生成核心跟随规则",() => {
  const productionRules=plain(Core.RULES);
  const inline=html.match(/\/\/ PUZZLE_CORE_START sha256:[a-f0-9]{64}\n([\s\S]*?)\/\/ PUZZLE_CORE_END/)[1];
  const client=fs.readFileSync(path.join(root,"wechat-client/generated/puzzle-core.js"),"utf8");
  const variants=[
    {dragThreshold:9,defaultAspect:1,seam:6,minPieceWidth:70,minPieceHeight:80,minGrid:4},
    {dragThreshold:1,defaultAspect:2,seam:0.5,minPieceWidth:60,minPieceHeight:75,minGrid:5},
    {dragThreshold:6,defaultAspect:0.5,seam:4,minPieceWidth:100,minPieceHeight:110,minGrid:2}
  ];
  const solved=Array.from({length:9},(_,i) => i);
  for(const rules of variants) for(const [code,commonJS] of [[inline,false],[client,true]]){
    const isolated=vm.createContext(commonJS ? {module:{exports:{}}} : {});
    vm.runInContext(code,isolated);
    const core=commonJS ? isolated.module.exports : isolated.PuzzleCore;
    Object.assign(core.RULES,rules);
    equal(core.RULES,rules);
    const web=harness(html,core);
    web.reset(solved,3,3);
    for(const [name,key] of ruleMappings) assert.equal(web.context[name],rules[key]);
    const size=Core.fitSize(360,600,rules.defaultAspect);
    const grid={c:Math.min(9,Math.max(rules.minGrid,Math.floor(size.width/rules.minPieceWidth))),
      r:Math.min(12,Math.max(rules.minGrid,Math.floor(size.height/rules.minPieceHeight)))};
    equal(core.adaptiveGrid(9,12,360,600),grid);
    equal(web.context.adaptiveGrid(9,12),grid);
    assert.notDeepEqual(plain(grid),plain(Core.adaptiveGrid(9,12,360,600)));
    web.context.IMG_DIMS[web.context.cur.img]={w:1200,h:805};
    equal(web.context.adaptiveGrid(9,12),core.adaptiveGrid(9,12,360,600,1200/805));
    delete web.context.IMG_DIMS[web.context.cur.img];
    web.originalRender();
    assert.equal(web.context.boardEl.children[0].children[1].style.boxShadow,
      "inset 0 "+rules.seam+"px 0 0 #e6e0d6,inset "+rules.seam+"px 0 0 0 #e6e0d6");
    let changed=false;
    for(const axis of ["clientX","clientY"]) for(const delta of [rules.dragThreshold-0.0001,rules.dragThreshold,rules.dragThreshold+0.0001]) for(const sign of [-1,1]){
      web.reset(solved,3,3);
      web.context.drag={grp:[0],startX:0,startY:0,moved:false};
      web.context.onMove({clientX:0,clientY:0,[axis]:sign*delta,preventDefault(){}});
      const expected=Math.abs(delta)>rules.dragThreshold;
      assert.equal(web.context.drag.moved,expected);
      if(expected!==(Math.abs(delta)>productionRules.dragThreshold)) changed=true;
    }
    assert.ok(changed,"注入阈值应实际改变拖拽判定");
  }
  equal(Core.RULES,productionRules,"不能改变生产核心规则值");
});

test("同步产物字节与 sha256 一致，首次插入/幂等/--check 差异退出且不写入",() => {
  const digest=createHash("sha256").update(source).digest("hex");
  const inline=html.match(/\/\/ PUZZLE_CORE_START sha256:([a-f0-9]{64})\n([\s\S]*?)\/\/ PUZZLE_CORE_END/);
  assert.ok(inline); assert.equal(inline[1],digest); assert.equal(inline[2],source);
  assert.equal(fs.readFileSync(path.join(root,"wechat-client/generated/puzzle-core.js"),"utf8"),source);
  assert.equal(inlineHtml(html,source),html);
  const first=inlineHtml(snapshot,source);
  assert.equal(first.replace(/<script>\n\/\/ PUZZLE_CORE_START[\s\S]*?\/\/ PUZZLE_CORE_END\n<\/script>\n/,""),snapshot);
  assert.equal(first.indexOf("// PUZZLE_CORE_START"),snapshot.indexOf("<script>")+9);
  assert.equal(inlineHtml(first,source),first);
  assert.throws(() => inlineHtml("<p>缺少脚本</p>",source));
  assert.throws(() => inlineHtml(html.replace("PUZZLE_CORE_END","BROKEN"),source));
  assert.throws(() => inlineHtml(html+first,source));
  assert.throws(() => inlineHtml(snapshot,source+"</script>\n"));
  function simulate(check,htmlValue,clientValue){
    const files=new Map([[path.join(root,"shared/puzzle-core.js"),source],[path.join(root,"index.html"),htmlValue]]);
    if(clientValue!==null) files.set(path.join(root,"wechat-client/generated/puzzle-core.js"),clientValue);
    const writes=[], messages=[], module={exports:{}};
    const fakeFs={
      readFileSync(file){ assert.ok(files.has(file)); return files.get(file); },
      existsSync:file => files.has(file),
      writeFileSync(file,content){ writes.push(file); files.set(file,content); }
    };
    const fakeRequire=id => id==="node:fs" ? fakeFs : require(id);
    fakeRequire.main=module;
    const process={argv:["node","sync-core.js",...(check ? ["--check"] : [])],exitCode:0};
    vm.runInNewContext(syncSource,{require:fakeRequire,module,__dirname:path.join(root,"tools"),process,
      console:{log:message => messages.push(message),error:message => messages.push(message)}});
    return {files,writes,messages,process};
  }
  const clean=simulate(true,html,source); assert.equal(clean.process.exitCode,0); equal(clean.writes,[]);
  for(const [htmlValue,clientValue] of [[snapshot,source],[html,source+"\n"],[snapshot,null]]){
    const drift=simulate(true,htmlValue,clientValue); assert.equal(drift.process.exitCode,1); equal(drift.writes,[]);
    assert.equal(drift.files.get(path.join(root,"index.html")),htmlValue);
  }
  const malformed=simulate(false,html.replace("PUZZLE_CORE_END","BROKEN"),null);
  assert.equal(malformed.process.exitCode,1); equal(malformed.writes,[]);
  const generated=simulate(false,snapshot,null);
  equal(generated.writes,[path.join(root,"index.html"),path.join(root,"wechat-client/generated/puzzle-core.js")]);
  assert.equal(generated.files.get(path.join(root,"index.html")),first);
  assert.equal(generated.files.get(path.join(root,"wechat-client/generated/puzzle-core.js")),source);
  const before=[html,fs.readFileSync(path.join(root,"wechat-client/generated/puzzle-core.js"),"utf8")];
  const result=spawnSync(process.execPath,[path.join(root,"tools/sync-core.js"),"--check"],{encoding:"utf8"});
  assert.equal(result.status,0,result.stderr);
  equal([fs.readFileSync(path.join(root,"index.html"),"utf8"),fs.readFileSync(path.join(root,"wechat-client/generated/puzzle-core.js"),"utf8")],before);
});
