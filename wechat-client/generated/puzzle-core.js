(function(root, factory){
  "use strict";
  if(typeof module === "object" && module.exports){
    module.exports = factory();
  }else{
    root.PuzzleCore = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function(){
  "use strict";

  var RULES = {
    minPieceWidth:45, minPieceHeight:50, minGrid:3,
    defaultAspect:805/1200, seam:2, dragThreshold:3
  };

  function rcOf(pos,c){ return {row:Math.floor(pos/c), col:pos%c}; }
  function posOf(row,col,c){ return row*c+col; }
  function shuffle(a,rng){
    if(rng === undefined) rng=Math.random;
    for(var i=a.length-1;i>0;i--){var j=Math.floor(rng()*(i+1));var t=a[i];a[i]=a[j];a[j]=t;}
    return a;
  }
  function isSolved(s){ for(var i=0;i<s.length;i++){ if(s[i]!==i) return false;} return true; }

  function joined(slots,c,a,b){
    var ra=rcOf(a,c), rb=rcOf(b,c);
    var sa=slots[a], sb=slots[b];
    var dr=rb.row-ra.row, dc=rb.col-ra.col;
    if(dr===0 && dc===1)  return (sa % c !== c-1) && (sb === sa+1);
    if(dr===0 && dc===-1) return (sa % c !== 0)   && (sb === sa-1);
    if(dr===1 && dc===0)  return sb === sa + c;
    if(dr===-1 && dc===0) return sb === sa - c;
    return false;
  }
  function computeGroups(slots,c,r){
    var n=c*r, groupId=new Array(n).fill(-1), groups=[];
    for(var p=0;p<n;p++){
      if(groupId[p]===-1){
        var id=groups.length, comp=[], stack=[p];
        groupId[p]=id;
        while(stack.length){
          var q=stack.pop(); comp.push(q);
          var rc=rcOf(q,c);
          var nb=[[rc.row-1,rc.col],[rc.row+1,rc.col],[rc.row,rc.col-1],[rc.row,rc.col+1]];
          for(var k=0;k<4;k++){
            var nr=nb[k][0], nc=nb[k][1];
            if(nr<0||nr>=r||nc<0||nc>=c) continue;
            var np=posOf(nr,nc,c);
            if(groupId[np]===-1 && joined(slots,c,q,np)){ groupId[np]=id; stack.push(np); }
          }
        }
        groups.push(comp);
      }
    }
    return {groups:groups, groupId:groupId};
  }
  function countJoined(slots,c,r){
    var cnt=0;
    for(var p=0;p<c*r;p++){
      var rc=rcOf(p,c);
      if(rc.col<c-1 && joined(slots,c,p,p+1)) cnt++;
      if(rc.row<r-1 && joined(slots,c,p,p+c)) cnt++;
    }
    return cnt;
  }
  function translateGroup(slots,c,r,grp,dCol,dRow){
    if(dCol===0 && dRow===0) return null;
    var A=grp.slice();
    var setA={}; A.forEach(function(p){ setA[p]=true; });
    var B=[];
    for(var i=0;i<A.length;i++){
      var rc=rcOf(A[i],c);
      var nr=rc.row+dRow, nc=rc.col+dCol;
      if(nr<0||nr>=r||nc<0||nc>=c) return null;
      B.push(posOf(nr,nc,c));
    }
    var setB={}; B.forEach(function(p){ setB[p]=true; });
    // 保持 DFS 组顺序：B-A 的碎片依次填回 A-B，不对槽位排序。
    var displaced=B.filter(function(p){ return !setA[p]; });
    var vacated=A.filter(function(p){ return !setB[p]; });
    if(displaced.length!==vacated.length) return null;
    var before=countJoined(slots,c,r), map={};
    for(var i=0;i<A.length;i++) map[A[i]]=B[i];
    for(var i=0;i<displaced.length;i++) map[displaced[i]]=vacated[i];
    var old=slots.slice(), res=slots.slice();
    for(var from in map){ res[map[from]]=old[from]; }
    var after=countJoined(res,c,r);
    return {slots:res, merged:after>before, before:before, after:after};
  }
  function hintPositions(slots){
    for(var pos=0;pos<slots.length;pos++){
      if(slots[pos]!==pos) return [pos,slots.indexOf(pos)];
    }
    return [];
  }
  function starsFor(moves,n){
    if(moves<=n*1.5) return 3;
    if(moves<=n*2.5) return 2;
    return 1;
  }
  function fitSize(wrapW,wrapH,aspect){
    var bw=wrapW, bh=bw/aspect;
    if(bh>wrapH){ bh=wrapH; bw=bh*aspect; }
    return {width:bw, height:bh};
  }
  function adaptiveGrid(mc,mr,wrapW,wrapH,aspect){
    if(wrapW===0||wrapH===0) return {c:mc, r:mr};
    if(aspect === undefined) aspect=RULES.defaultAspect;
    var size=fitSize(wrapW,wrapH,aspect);
    var maxC=Math.max(RULES.minGrid, Math.floor(size.width/RULES.minPieceWidth));
    var maxR=Math.max(RULES.minGrid, Math.floor(size.height/RULES.minPieceHeight));
    return {c:Math.min(mc,maxC), r:Math.min(mr,maxR)};
  }
  function sliceRect(pieceId,c,r,imgW,imgH){
    var rc=rcOf(pieceId,c), sw=imgW/c, sh=imgH/r;
    return {sx:rc.col*sw, sy:rc.row*sh, sw:sw, sh:sh};
  }
  function advanceProgress(progress,tid,lv,stars){
    var next=Object.assign({},progress), themes=Object.assign({},progress.themes);
    var tp=Object.assign({},themes[tid] || {unlocked:1, stars:{}});
    tp.stars=Object.assign({},tp.stars);
    var prev=tp.stars[lv]||0;
    if(stars>prev) tp.stars[lv]=stars;
    if(lv+1>tp.unlocked) tp.unlocked=lv+1;
    Object.defineProperty(themes,tid,{value:tp, enumerable:true, writable:true, configurable:true});
    next.themes=themes;
    return next;
  }
  function defaultProgress(){ return {themes:{}}; }

  return {
    VERSION:"1.0.0", RULES:RULES,
    rcOf:rcOf, posOf:posOf, shuffle:shuffle, isSolved:isSolved,
    joined:joined, computeGroups:computeGroups, countJoined:countJoined,
    translateGroup:translateGroup, hintPositions:hintPositions, starsFor:starsFor,
    adaptiveGrid:adaptiveGrid, fitSize:fitSize, sliceRect:sliceRect,
    advanceProgress:advanceProgress, defaultProgress:defaultProgress
  };
});
