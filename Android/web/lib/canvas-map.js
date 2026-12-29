// Offline 2D renderer for the bundled vector PMTiles archive.
(function () {
  'use strict';
  var DEBUG = false; // true = log timings and label traces
  var MAX_LAT = 85.05112878;
  // Performance logs. In logcat, filter by ATLASPERF. Set PERF=false to turn off.
  var PERF = true, SLOW_DRAW_MS = 16, JANK_MS = 34;
  var perfStats={}, perfTimer=0;
  // One plain string per line: logcat shows objects as [object Object].
  function perfLog(msg){if(PERF)console.log('ATLASPERF '+msg);}
  function ms(v){return v.toFixed(1);}
  function perfStat(name,v){
    if(!PERF)return;
    var s=perfStats[name]||(perfStats[name]={n:0,total:0,max:0});
    s.n++;s.total+=v;if(v>s.max)s.max=v;
    if(perfTimer)return;
    perfTimer=setTimeout(function(){
      perfTimer=0;
      var names=Object.keys(perfStats).sort(function(a,b){return perfStats[b].total-perfStats[a].total;});
      perfLog('SUMMARY(ms) '+names.map(function(k){var t=perfStats[k];return k+'[n='+t.n+' avg='+ms(t.total/t.n)+' max='+ms(t.max)+']';}).join(' '));
      perfStats={};
    },2000);
  }
  if(PERF&&typeof PerformanceObserver!=='undefined'){
    try{new PerformanceObserver(function(list){list.getEntries().forEach(function(e){perfStat('longtask',e.duration);});}).observe({entryTypes:['longtask']});}catch(e){}
  }
  var DEG_TO_RAD = Math.PI / 180;
  var RAD_TO_DEG = 180 / Math.PI;
  var MAX_DECODED_TILES = 160;
  var MAX_TILE_BITMAPS = 40;
  var MAX_TILE_BITMAP_PX = 1000; // Prefer the reusable pan buffer at zoom 14 on DPR=2 devices.
  var MAX_TILE_BITMAP_PIXELS = 10 * 1024 * 1024;
  var MAX_LABEL_SPRITES = 220;
  var MAX_STALE_REBUILDS_PER_FRAME = 2;
  // Fling inertia (px / ms units), tuned to feel like MapLibre's drag pan.
  var INERTIA_MIN_SPEED = 0.12;
  var INERTIA_MAX_SPEED = 1.4;
  var INERTIA_DECELERATION = 0.00075;
  var INERTIA_MAX_DURATION = 1500;
  var INERTIA_SAMPLE_WINDOW = 120;
  var DETAIL_ROAD_MIN_ZOOM = {'streets-tertiary':12,'streets-residential':14,'streets-unclassified':14,'streets-pedestrian':15};
  var PLACE_LABEL_LAYERS = {'place-labels':1,'pois':1,'public-transport':1,'sites-generic-label':1,'street-labels':1};

  function ll(p) { return Array.isArray(p) ? {lng:p[0],lat:p[1]} : p; }
  function worldWithN(p,n) {
    p=ll(p); var lat=Math.max(-MAX_LAT,Math.min(MAX_LAT,p.lat))*DEG_TO_RAD;
    return {x:(p.lng+180)/360*n,y:(1-Math.log(Math.tan(lat)+1/Math.cos(lat))/Math.PI)/2*n};
  }
  function world(p,z) { return worldWithN(p,512*Math.pow(2,z)); }
  function unworld(p,z) {
    var n=512*Math.pow(2,z);
    return {lng:p.x/n*360-180,lat:Math.atan(Math.sinh(Math.PI*(1-2*p.y/n)))*RAD_TO_DEG};
  }
  // Mercator world coords depend only on zoom, not on the pan center. Cache them
  // per coordinate so panning at a fixed zoom subtracts the center instead of
  // re-running log/tan/cos for every route point, marker and place on each frame.
  function worldPtFor(p,n){
    var c=p._wpt;
    if(c&&c.n===n)return c.pt;
    var a=worldWithN(p,n),pt=[a.x,a.y];
    try{p._wpt={n:n,pt:pt};}catch(e){}
    return pt;
  }
  function worldPtsFor(coords,n){
    var c=coords._wpts;
    if(c&&c.n===n)return c.pts;
    var pts=new Array(coords.length);
    for(var i=0;i<coords.length;i++){var a=worldWithN(coords[i],n);pts[i]=[a.x,a.y];}
    try{coords._wpts={n:n,pts:pts};}catch(e){}
    return pts;
  }
  // Route coordinates are static far more often than the camera moves. Cache
  // their Path2D in Mercator world pixels so a pan redraw does not replay every
  // GeoJSON vertex through JavaScript and Canvas lineTo calls.
  function cachedRoutePath(coords,n){
    if(typeof Path2D==='undefined')return null;
    var cached=coords._atlasRoutePath;
    if(cached&&cached.n===n)return cached.path;
    var pts=worldPtsFor(coords,n),path=new Path2D();
    if(pts.length){
      path.moveTo(pts[0][0],pts[0][1]);
      var lastX=pts[0][0],lastY=pts[0][1],lastIndex=pts.length-1;
      for(var i=1;i<pts.length;i++){
        var px=pts[i][0],py=pts[i][1];
        if(i===lastIndex||Math.abs(px-lastX)+Math.abs(py-lastY)>=0.75){
          path.lineTo(px,py);lastX=px;lastY=py;
        }
      }
    }
    try{coords._atlasRoutePath={n:n,path:path};}catch(e){}
    return path;
  }
  // Cache line-symbol arrow anchors too. Their spacing is specified in screen
  // pixels, which equal Mercator world pixels at the current zoom.
  function cachedRouteArrowAnchors(coords,n,spacing){
    var key=n+'|'+spacing,cached=coords._atlasArrowAnchors;
    if(cached&&cached.key===key)return cached.anchors;
    var pts=worldPtsFor(coords,n),anchors=[];
    if(pts.length>1){
      var total=0,next=spacing*0.5;
      for(var i=1;i<pts.length;i++){
        var a=pts[i-1],b=pts[i],dx=b[0]-a[0],dy=b[1]-a[1];
        var len=Math.sqrt(dx*dx+dy*dy);
        if(!len)continue;
        var angle=Math.atan2(dy,dx),invLen=1/len;
        while(next<=total+len){
          var t=(next-total)*invLen;
          anchors.push([a[0]+dx*t,a[1]+dy*t,angle]);
          next+=spacing;
        }
        total+=len;
      }
    }
    try{coords._atlasArrowAnchors={key:key,anchors:anchors};}catch(e){}
    return anchors;
  }
  function Bounds(a,b) {
    this.w=Infinity; this.s=Infinity; this.e=-Infinity; this.n=-Infinity;
    if(a) this.extend(a); if(b) this.extend(b);
  }
  Bounds.prototype.extend=function(p) { p=ll(p); this.w=Math.min(this.w,p.lng); this.e=Math.max(this.e,p.lng); this.s=Math.min(this.s,p.lat); this.n=Math.max(this.n,p.lat); return this; };
  Bounds.prototype.contains=function(p) { p=ll(p); return p.lng>=this.w&&p.lng<=this.e&&p.lat>=this.s&&p.lat<=this.n; };
  Bounds.convert=function(a) { return new Bounds(a[0],a[1]); };

  // Minimal MVT protobuf reader. Coordinates remain in tile space.
  function Reader(buf) { this.b=new Uint8Array(buf); this.p=0; }
  Reader.prototype.v=function() {
    var v=0,m=1,c;
    do { if(this.p>=this.b.length) throw Error('Truncated tile'); c=this.b[this.p++]; v+=(c&127)*m; m*=128; } while(c&128);
    return v;
  };
  Reader.prototype.bytes=function() { var n=this.v(), p=this.p; this.p+=n; if(this.p>this.b.length) throw Error('Truncated tile'); return this.b.subarray(p,this.p); };
  Reader.prototype.skip=function(w) {
    if(w===0) this.v(); else if(w===1) this.p+=8; else if(w===2) { var n=this.v(); this.p+=n; } else if(w===5) this.p+=4; else throw Error('Invalid tile field');
  };
  var decoder=new TextDecoder('utf-8');
  function packed(b) { var r=new Reader(b), a=[]; while(r.p<r.b.length) a.push(r.v()); return a; }
  function value(b) {
    var r=new Reader(b), out=null;
    while(r.p<r.b.length) {
      var t=r.v(), f=t>>3,w=t&7;
      if(f===1&&w===2) out=decoder.decode(r.bytes());
      else if((f===2&&w===5)||(f===3&&w===1)) {
        var size=w===5?4:8, v=new DataView(r.b.buffer,r.b.byteOffset+r.p,size);
        out=size===4?v.getFloat32(0,true):v.getFloat64(0,true); r.p+=size;
      } else if(w===0) { out=r.v(); if(f===7) out=!!out; else if(f===6) out=out%2?-(out+1)/2:out/2; }
      else r.skip(w);
    }
    return out;
  }
  function decodeTile(buf) {
    var r=new Reader(buf), layers={};
    while(r.p<r.b.length) {
      var tag=r.v(); if((tag>>3)!==3) {r.skip(tag&7); continue;}
      var l=new Reader(r.bytes()), name='', extent=4096, keys=[], vals=[], raw=[];
      while(l.p<l.b.length) {
        var t=l.v(), f=t>>3,w=t&7;
        if(f===1) name=decoder.decode(l.bytes());
        else if(f===2) raw.push(l.bytes());
        else if(f===3) keys.push(decoder.decode(l.bytes()));
        else if(f===4) vals.push(value(l.bytes()));
        else if(f===5) extent=l.v(); else l.skip(w);
      }
      var features=[];
      for(var rfi=0;rfi<raw.length;rfi++) {
        var q=new Reader(raw[rfi]), tags=[], geom=[], type=0;
        while(q.p<q.b.length) {
          var t=q.v(), f=t>>3,w=t&7;
          if(f===2) tags=packed(q.bytes()); else if(f===3) type=q.v();
          else if(f===4) geom=packed(q.bytes()); else q.skip(w);
        }
        var props={}; for(var i=0;i+1<tags.length;i+=2) props[keys[tags[i]]]=vals[tags[i+1]];
        var paths=[], path=null,x=0,y=0,k=0;
        while(k<geom.length) {
          var cmd=geom[k++], op=cmd&7, count=cmd>>3;
          if(op===7) { if(path&&path.length) path.push(path[0]); continue; }
          if(op!==1&&op!==2) break;
          while(count--&&k+1<geom.length) {
            var dx=geom[k++],dy=geom[k++];
            x+=dx%2?-(dx+1)/2:dx/2; y+=dy%2?-(dy+1)/2:dy/2;
            if(op===1||!path) {path=[];paths.push(path);} path.push([x,y]);
          }
        }
        features.push({type:type,properties:props,paths:paths,extent:extent});
      }
      layers[name]=features;
    }
    return layers;
  }

  // Decode vector tiles away from the UI thread when Blob workers are allowed.
  // The original synchronous decoder remains the compatibility fallback.
  var tileDecoderWorker=null, tileDecoderWorkerFailed=false;
  var tileDecodeJobs=Object.create(null), tileDecodeSequence=0;
  function decodeTileFallback(buffer,callback){
    var started=performance.now();
    try{callback(decodeTile(buffer),performance.now()-started,false,null);}
    catch(error){callback(null,performance.now()-started,false,error);}
  }
  function getTileDecoderWorker(){
    if(tileDecoderWorker||tileDecoderWorkerFailed)return tileDecoderWorker;
    if(typeof Worker==='undefined'||typeof Blob==='undefined'||typeof URL==='undefined'||!URL.createObjectURL){
      tileDecoderWorkerFailed=true;perfLog('DECODER mode=main reason=workers-unsupported');return null;
    }
    try{
      var workerSource=[
        "var decoder=new TextDecoder('utf-8');",
        'var Reader='+Reader.toString()+';',
        'Reader.prototype.v='+Reader.prototype.v.toString()+';',
        'Reader.prototype.bytes='+Reader.prototype.bytes.toString()+';',
        'Reader.prototype.skip='+Reader.prototype.skip.toString()+';',
        'var packed='+packed.toString()+';',
        'var value='+value.toString()+';',
        'var decodeTile='+decodeTile.toString()+';',
        "self.onmessage=function(e){var started=performance.now();try{var layers=decodeTile(e.data.buffer);self.postMessage({id:e.data.id,layers:layers,decodeMs:performance.now()-started});}catch(error){self.postMessage({id:e.data.id,error:String(error&&error.message||error)});}};"
      ].join('\n');
      var blobUrl=URL.createObjectURL(new Blob([workerSource],{type:'application/javascript'}));
      var worker=new Worker(blobUrl);
      worker._atlasBlobUrl=blobUrl;
      worker.onmessage=function(event){
        var data=event.data||{},job=tileDecodeJobs[data.id];
        if(!job)return;
        delete tileDecodeJobs[data.id];
        if(data.error)job.callback(null,Number(data.decodeMs)||0,true,new Error(data.error));
        else job.callback(data.layers,Number(data.decodeMs)||0,true,null);
      };
      worker.onerror=function(){
        tileDecoderWorkerFailed=true;
        perfLog('DECODER mode=main reason=worker-runtime-failed');
        try{worker.terminate();}catch(ignore){}
        if(worker._atlasBlobUrl&&URL.revokeObjectURL)URL.revokeObjectURL(worker._atlasBlobUrl);
        tileDecoderWorker=null;
        var ids=Object.keys(tileDecodeJobs);
        for(var i=0;i<ids.length;i++){
          var job=tileDecodeJobs[ids[i]];delete tileDecodeJobs[ids[i]];
          decodeTileFallback(job.buffer,job.callback);
        }
      };
      tileDecoderWorker=worker;
      perfLog('DECODER mode=worker');
    }catch(error){
      tileDecoderWorkerFailed=true;
      perfLog('DECODER mode=main reason=worker-init-failed');
    }
    return tileDecoderWorker;
  }
  function decodeTileAsync(buffer,callback){
    var worker=getTileDecoderWorker();
    if(!worker){decodeTileFallback(buffer,callback);return;}
    var id=++tileDecodeSequence;
    tileDecodeJobs[id]={buffer:buffer,callback:callback};
    try{
      // Clone rather than transfer the small compressed buffer so a worker
      // startup/runtime failure can still fall back without fetching the tile again.
      worker.postMessage({id:id,buffer:buffer});
    }catch(error){
      var job=tileDecodeJobs[id];delete tileDecodeJobs[id];
      decodeTileFallback(job.buffer,job.callback);
    }
  }

  function expr(v,p,z,type) {
    if(v===null||v===undefined||typeof v!=='object') return v;
    if(!Array.isArray(v)) {
      if(v.stops) { var out=v.stops[0][1]; for(var si=0;si<v.stops.length;si++){if(z>=v.stops[si][0]) out=v.stops[si][1];} return out; }
      return v;
    }
    var op=v[0], len=v.length, i, x;
    if(op==='get') return p[v[1]];
    if(op==='has') return Object.prototype.hasOwnProperty.call(p,v[1]);
    if(op==='!has') return !Object.prototype.hasOwnProperty.call(p,v[1]);
    if(op==='literal') return v[1];
    if(op==='zoom') return z;
    if(op==='\u0024type'||op==='geometry-type') return ['','Point','LineString','Polygon'][type];
    if(op==='concat') { var str=''; for(i=1;i<len;i++){x=expr(v[i],p,z,type);if(x!==undefined&&x!==null)str+=String(x);} return str; }
    if(op==='coalesce') { for(i=1;i<len;i++){x=expr(v[i],p,z,type);if(x!==null&&x!==undefined&&x!=='') return x;} return ''; }
    if(op==='all') { for(i=1;i<len;i++) if(!expr(v[i],p,z,type)) return false; return true; }
    if(op==='any') { for(i=1;i<len;i++) if(expr(v[i],p,z,type)) return true; return false; }
    if(op==='!') return !expr(v[1],p,z,type);
    if(op==='match') {
      var mx=expr(v[1],p,z,type);
      for(i=2;i<len-1;i+=2){ var mv=v[i]; if(Array.isArray(mv)?mv.indexOf(mx)>=0:mv===mx) return expr(v[i+1],p,z,type); }
      return expr(v[len-1],p,z,type);
    }
    if(op==='case') {
      for(i=1;i<len-1;i+=2) if(expr(v[i],p,z,type)) return expr(v[i+1],p,z,type);
      return expr(v[len-1],p,z,type);
    }
    if(op==='step') {
      var sx=Number(expr(v[1],p,z,type)),sout=expr(v[2],p,z,type);
      for(i=3;i<len-1;i+=2) if(sx>=v[i]) sout=expr(v[i+1],p,z,type);
      return sout;
    }
    if(op==='interpolate') {
      var ix=Number(expr(v[2],p,z,type));
      for(i=3;i<len;i+=2){
        if(ix<=v[i]){
          if(i===3) return expr(v[i+1],p,z,type);
          var lo=v[i-2],hi=v[i],u=expr(v[i-1],p,z,type),v2=expr(v[i+1],p,z,type);
          return typeof u==='number'&&typeof v2==='number'?u+(v2-u)*(ix-lo)/(hi-lo):u;
        }
      }
      return expr(v[len-1],p,z,type);
    }
    var a0=v[1], vx=Array.isArray(a0)?expr(a0,p,z,type):(typeof a0==='string'?p[a0]:a0);
    if(op==='in'||op==='!in') {
      var found=false;
      for(i=2;i<len;i++){ var q=expr(v[i],p,z,type); if(Array.isArray(q)?q.indexOf(vx)>=0:q===vx){found=true;break;} }
      return op==='in'?found:!found;
    }
    var vy=expr(v[2],p,z,type);
    if(op==='==') return vx===vy; if(op==='!=') return vx!==vy;
    if(op==='>') return vx>vy; if(op==='>=') return vx>=vy; if(op==='<') return vx<vy; if(op==='<=') return vx<=vy;
    return undefined;
  }
  // Cache tile-local vector paths so rebuilding bitmaps or drawing without
  // bitmaps does not rebuild every MVT geometry from coordinate arrays.
  function cachedMvtPath(f,size,close) {
    if(typeof Path2D==='undefined')return null;
    var key=size.toFixed(3)+(close?'p':'l'),cache=f._atlasPathCache||(f._atlasPathCache=[]);
    for(var ci=0;ci<cache.length;ci++)if(cache[ci].key===key)return cache[ci].path;
    var path=new Path2D();
    var invExt=size/f.extent;
    for(var pi=0;pi<f.paths.length;pi++){
      var points=f.paths[pi];
      for(var i=0;i<points.length;i++){
        var pt=points[i],x=pt[0]*invExt,y=pt[1]*invExt;
        if(i)path.lineTo(x,y);else path.moveTo(x,y);
      }
      if(close)path.closePath();
    }
    cache.push({key:key,path:path});if(cache.length>3)cache.shift();return path;
  }
  // Style filters only change when their expression or tile zoom changes. Reusing
  // the result avoids re-running nested MapLibre expressions for every rebuild.
  function cachedFilterMatch(feature,layer,zoom) {
    if(!layer.filter)return true;
    var cache=feature._atlasFilterCache||(feature._atlasFilterCache=Object.create(null));
    var entry=cache[layer.id];
    if(entry&&entry.filter===layer.filter&&entry.zoom===zoom)return entry.matches;
    var matches=!!expr(layer.filter,feature.properties,zoom,feature.type);
    cache[layer.id]={filter:layer.filter,zoom:zoom,matches:matches};
    return matches;
  }
  function featureBBox(f) {
    if(f._atlasBBox)return f._atlasBBox;
    var minX=Infinity,minY=Infinity,maxX=-Infinity,maxY=-Infinity;
    var paths=f.paths;
    for(var pi=0;pi<paths.length;pi++){
      var pts=paths[pi];
      for(var i=0;i<pts.length;i++){
        var x=pts[i][0],y=pts[i][1];
        if(x<minX)minX=x;if(x>maxX)maxX=x;
        if(y<minY)minY=y;if(y>maxY)maxY=y;
      }
    }
    var box=minX<=maxX?[minX,minY,maxX,maxY]:null;
    f._atlasBBox=box;
    return box;
  }
  function getTraceTarget(textLower) {
    if(textLower.indexOf('khalifa')>=0||textLower.indexOf('\u062e\u0644\u064a\u0641\u0629')>=0)return 'Khalifa';
    if(textLower.indexOf('george')>=0||textLower.indexOf('\u062c\u0648\u0631\u062c')>=0)return 'George';
    return '';
  }
  function CanvasMap(opts) {
    var self=this;
    this.el=typeof opts.container==='string'?document.getElementById(opts.container):opts.container;
    this.center=ll(opts.center); this.zoom=opts.zoom||13;this.bearing=0;
    // Keep the offline Canvas renderer on the same expanded v4 coverage as index.html.
    this.limits=Bounds.convert(opts.maxBounds||[[9.9002871,36.6377205],[10.4160749,37.113771]]);
    this.placeLabelMinZoom=typeof opts.placeLabelMinZoom==='number'?opts.placeLabelMinZoom:21;
    this.offlinePlacesMinZoom=this.placeLabelMinZoom;
    this.events={}; this.sources={}; this.layers=[]; this.markers=[]; this.images={};
    this.cache={}; this.pending={}; this.tileOrder=[];
    this.tileBitmaps={}; this.tileBitmapOrder=[];
    this._symCache={};
    this._labelSprites={}; this._labelSpriteOrder=[]; this._labelSpriteDpr=0;
    this._panCanvas=null; this._panSwap=null; this._panCtx=null; this._panSwapCtx=null;
    this._panState={valid:false,zoom:-1,bearing:0,styleVersion:0,w:0,h:0,dpr:0,centerX:0,centerY:0,tileSetKey:''};
    this._panSubpixelDirty=false;
    this._tilesPendingRedraw=false;
    this._viewMargin=0;
    this._glide={valid:false,zoom:-1,bearing:0,styleVersion:0,centerX:0,centerY:0,margin:0,dx:0,dy:0};
    this._pinchView=null;
    this._inertia=null; this._inertiaFrame=0;
    this._glideApplyFrame=0; this._glidePending=null;
    this.hits=[]; this.ready=false;
    this._pWhy={}; this._pBuilds=0; this._pBuildMs=0; this._pSymMs=0; this._pMode=''; this._pGlides=0; this._pDraws=0; this._watching=false; this._watchUntil=0;
    this._frameId=0; this._drawn=null; this._wheelTimer=0;
    this._styleVersion=1; this._clamped=false; this._interacting=false; this._pinching=false;
    this.el.innerHTML=''; this.el.style.touchAction='none'; this.el.style.overflow='hidden';
    this._view=document.createElement('canvas');
    this._view.style.cssText='position:absolute;left:0;top:0;pointer-events:none;z-index:0;will-change:transform;';
    this.el.appendChild(this._view);
    try { this._vctx=this._view.getContext('2d',{alpha:false})||this._view.getContext('2d'); }
    catch(e) { this._vctx=this._view.getContext('2d'); }
    this.canvas=document.createElement('canvas');
    this.canvas.style.cssText='position:absolute;left:0;top:0;width:100%;height:100%;touch-action:none;z-index:1;';
    this.el.appendChild(this.canvas);
    this.ctx=this._vctx;
    this.setStyle(opts.style);
    this.archive=new pmtiles.PMTiles(new URL('./data/pmtiles/tunis.pmtiles',location.href).href);
    // Use the same local sprite sheet as the WebGL style.
    this.spriteImage=new Image();
    this.spriteImage.onload=function(){self.render();};
    this.spriteImage.src='./sprites/sprites.png';
    fetch('./sprites/sprites.json').then(function(r){return r.json();}).then(function(data){
      self.spriteIndex=data; self.render();
    }).catch(function(e){console.warn('[Atlas Canvas] Sprite sheet: '+e.message);});
    this.bindInput(); this.resize();
    if(typeof ResizeObserver!=='undefined'){
      this.resizeObserver=new ResizeObserver(function(){self.resize();});
      this.resizeObserver.observe(this.el);
    }
    setTimeout(function(){self.ready=true;self.fire('load',{});self.render();},0);
  }
  CanvasMap.prototype._invalidateStyle=function(){
    this._styleVersion++;
    this._bgColor=null;
    this._omtGeomLayers=null;
    this._omtSymLayers=null;
    this._geoLayers=null;
    this.tileBitmaps={};
    this.tileBitmapOrder=[];
    this._symCache={};
    this._labelSprites={};
    this._labelSpriteOrder=[];
    this._panState.valid=false;
    this._glide.valid=false;
  };
  CanvasMap.prototype._syncLayerLists=function(){
    if(this._omtGeomLayers&&this._omtSymLayers&&this._geoLayers)return;
    var geom=[],sym=[],geo=[];
    for(var i=0;i<this.layers.length;i++){
      var l=this.layers[i];
      if(l.source==='omt'&&l['source-layer']){
        if(l.type==='symbol')sym.push(l);
        else geom.push(l);
      } else {
        geo.push(l);
      }
    }
    var bg=this.getLayer('background');
    this._bgColor=bg&&bg.paint&&bg.paint['background-color']||'#f5f3f0';
    this._omtGeomLayers=geom;
    this._omtSymLayers=sym;
    this._geoLayers=geo;
  };
  CanvasMap.prototype.on=function(type,layer,fn) { if(typeof layer==='function'){fn=layer;layer=null;} (this.events[type]||(this.events[type]=[])).push({layer:layer,fn:fn});return this; };
  CanvasMap.prototype.once=function(type,fn) {var self=this;function cb(e){self.off(type,cb);fn(e);}return this.on(type,cb);};
  CanvasMap.prototype.off=function(type,fn){this.events[type]=(this.events[type]||[]).filter(function(h){return h.fn!==fn;});return this;};
  CanvasMap.prototype.fire=function(type,e) {var self=this;(this.events[type]||[]).slice().forEach(function(h){if(!h.layer) h.fn(e); else if(e.point){var f=self.queryRenderedFeatures(e.point,{layers:Array.isArray(h.layer)?h.layer:[h.layer]});if(f.length){var ev=Object.assign({},e,{features:f});h.fn(ev);}}});return this;};
  CanvasMap.prototype.setStyle=function(style) {var self=this;this.layers=[];this.sources={};(style.layers||[]).forEach(function(l){self.layers.push(l);});Object.keys(style.sources||{}).forEach(function(k){self.addSource(k,style.sources[k]);});this._invalidateStyle();};
  CanvasMap.prototype.isStyleLoaded=function(){return this.ready;};
  CanvasMap.prototype.addSource=function(id,src){var obj=Object.assign({},src);obj.setData=function(d){obj.data=d;self._glide.valid=false;selfRender();return obj;};var self=this;function selfRender(){self.render();}this.sources[id]=obj;return this;};
  CanvasMap.prototype.getSource=function(id){return this.sources[id];};
  CanvasMap.prototype.removeSource=function(id){delete this.sources[id];return this;};
  CanvasMap.prototype.getLayer=function(id){for(var i=0;i<this.layers.length;i++)if(this.layers[i].id===id)return this.layers[i];return undefined;};
  CanvasMap.prototype.addLayer=function(l,before){var i=this.layers.findIndex(function(x){return x.id===before;});if(i<0)this.layers.push(l);else this.layers.splice(i,0,l);this._invalidateStyle();this.render();return this;};
  CanvasMap.prototype.removeLayer=function(id){this.layers=this.layers.filter(function(l){return l.id!==id;});this._invalidateStyle();this.render();return this;};
  CanvasMap.prototype.moveLayer=function(id){var l=this.getLayer(id);if(l){this.removeLayer(id);this.addLayer(l);}return this;};
  CanvasMap.prototype.setLayoutProperty=function(id,k,v){var l=this.getLayer(id);if(l){(l.layout||(l.layout={}))[k]=v;this._invalidateStyle();this.render();}return this;};
  CanvasMap.prototype.getLayoutProperty=function(id,k){var l=this.getLayer(id);return l&&l.layout&&l.layout[k];};
  CanvasMap.prototype.setPaintProperty=function(id,k,v){var l=this.getLayer(id);if(l){(l.paint||(l.paint={}))[k]=v;this._invalidateStyle();this.render();}return this;};
  CanvasMap.prototype.getPaintProperty=function(id,k){var l=this.getLayer(id);return l&&l.paint&&l.paint[k];};
  CanvasMap.prototype.setFilter=function(id,f){var l=this.getLayer(id);if(l){l.filter=f;this._invalidateStyle();this.render();}return this;};
  CanvasMap.prototype.hasImage=function(id){return !!this.images[id];};
  CanvasMap.prototype.addImage=function(id,data,options){this.images[id]={data:data,pixelRatio:options&&options.pixelRatio||1};this.render();return this;};
  CanvasMap.prototype._glideWorldDelta=function(g){
    var dx=g.dx,dy=g.dy;
    if(g.bearing!==0){var r=g.bearing*DEG_TO_RAD,co=Math.cos(r),si=Math.sin(r);return {x:dx*co-dy*si,y:dx*si+dy*co};}
    return {x:dx,y:dy};
  };
  CanvasMap.prototype._syncCenterFromGlide=function(){
    var g=this._glide;
    this._glidePending=null;
    if(!g.valid||(g.dx===0&&g.dy===0))return;
    var d=this._glideWorldDelta(g);
    this.center=unworld({x:g.centerX-d.x,y:g.centerY-d.y},g.zoom);
    this._clamped=false;
    g.valid=false;
    g.dx=0;g.dy=0;
  };
  CanvasMap.prototype._effectiveCenter=function(){
    var g=this._glide;
    if(g.valid&&(g.dx!==0||g.dy!==0)){var d=this._glideWorldDelta(g);return unworld({x:g.centerX-d.x,y:g.centerY-d.y},g.zoom);}
    return this.center;
  };
  // Apply a compositor glide immediately (used inside rAF: inertia frames).
  CanvasMap.prototype._applyGlideNow=function(dx,dy){
    this._glide.dx=dx;this._glide.dy=dy;this._glidePending=null;
    this._pGlides++;
    this._view.style.transform='translate3d('+dx+'px,'+dy+'px,0)';
    for(var i=0;i<this.markers.length;i++)this.markers[i].shiftBy(dx,dy);
  };
  // Coalesce pointer-driven glide updates to one per animation frame so touch
  // events faster than the display refresh do not thrash the DOM out of vsync.
  CanvasMap.prototype._applyGlide=function(dx,dy){
    this._glide.dx=dx;this._glide.dy=dy;
    this._glidePending={x:dx,y:dy};
    if(this._glideApplyFrame)return;
    var self=this;
    this._glideApplyFrame=requestAnimationFrame(function(){
      self._glideApplyFrame=0;
      var p=self._glidePending;
      if(p)self._applyGlideNow(p.x,p.y);
    });
  };
  CanvasMap.prototype._cancelInertia=function(){
    if(this._inertiaFrame){cancelAnimationFrame(this._inertiaFrame);this._inertiaFrame=0;}
    if(!this._inertia)return;
    this._inertia=null;
    this._syncCenterFromGlide();
    this._clamped=false;
    this.render();
    this.fire('moveend',{});
  };
  // Kinetic pan after a flick: ease-out (constant deceleration) from the release
  // velocity, reusing the GPU glide and recentering the buffer when it runs out
  // of pre-rendered margin. Stops at maxBounds; moveend fires when it settles.
  CanvasMap.prototype._startInertia=function(vx,vy){
    var speed=Math.hypot(vx,vy);
    if(speed<INERTIA_MIN_SPEED)return false;
    if(speed>INERTIA_MAX_SPEED){var k=INERTIA_MAX_SPEED/speed;vx*=k;vy*=k;speed=INERTIA_MAX_SPEED;}
    var duration=Math.min(INERTIA_MAX_DURATION,speed/INERTIA_DECELERATION);
    var distX=vx*duration/2,distY=vy*duration/2;
    var self=this,zoom=this.zoom,bearing=this.bearing;
    var start=world(this._effectiveCenter(),zoom);
    var bounds=bearing===0?this._computePanBounds(start,zoom):null;
    var cb=1,sb=0;
    if(bearing!==0){var rb=bearing*DEG_TO_RAD;cb=Math.cos(rb);sb=Math.sin(rb);}
    var t0=performance.now();
    this._inertia={zoom:zoom,bearing:bearing};
    function finish(){
      self._inertia=null;
      self._syncCenterFromGlide();
      self._clamped=false;
      self._flushPendingTileRedraw();
      self.render();
      self.fire('moveend',{});self.fire('zoomend',{});
    }
    function step(){
      self._inertiaFrame=0;
      if(!self._inertia)return;
      var t=performance.now()-t0;
      var done=t>=duration;
      var u=done?1:t/duration,ease=1-(1-u)*(1-u);
      var ox=distX*ease,oy=distY*ease;
      if(bounds){
        var pinnedX=vx===0||ox<=bounds.minDX||ox>=bounds.maxDX;
        var pinnedY=vy===0||oy<=bounds.minDY||oy>=bounds.maxDY;
        ox=Math.max(bounds.minDX,Math.min(bounds.maxDX,ox));
        oy=Math.max(bounds.minDY,Math.min(bounds.maxDY,oy));
        if(pinnedX&&pinnedY)done=true;
      }
      var wx=ox*cb-oy*sb,wy=ox*sb+oy*cb;
      var targetX=start.x-wx,targetY=start.y-wy;
      var g=self._glide;
      if(g.valid&&g.zoom===zoom&&g.bearing===bearing&&g.styleVersion===self._styleVersion){
        var wdx=g.centerX-targetX,wdy=g.centerY-targetY;
        var relX=wdx*cb+wdy*sb,relY=-wdx*sb+wdy*cb;
        var lim=g.margin-20;
        if(relX>=-lim&&relX<=lim&&relY>=-lim&&relY<=lim){
          self._applyGlideNow(relX,relY);
          if(done)finish();else self._inertiaFrame=requestAnimationFrame(step);
          return;
        }
      }
      g.valid=false;g.dx=0;g.dy=0;self._glidePending=null;
      self.center=unworld({x:targetX,y:targetY},zoom);
      self._clamped=false;
      self.render('fling-past-margin');
      if(done)finish();else self._inertiaFrame=requestAnimationFrame(step);
    }
    this._inertiaFrame=requestAnimationFrame(step);
    return true;
  };
  CanvasMap.prototype.getCanvas=function(){return this.canvas;};
  CanvasMap.prototype.getCenter=function(){return this._effectiveCenter();};
  CanvasMap.prototype.getZoom=function(){return this.zoom;};
  CanvasMap.prototype.getBearing=function(){return this.bearing;};
  CanvasMap.prototype.project=function(p){var a=world(p,this.zoom),c=world(this._effectiveCenter(),this.zoom),dx=a.x-c.x,dy=a.y-c.y,r=-this.bearing*DEG_TO_RAD,co=Math.cos(r),si=Math.sin(r);return {x:dx*co-dy*si+this.w/2,y:dx*si+dy*co+this.h/2};};
  CanvasMap.prototype.unproject=function(p){var c=world(this._effectiveCenter(),this.zoom),dx=p.x-this.w/2,dy=p.y-this.h/2,r=this.bearing*DEG_TO_RAD,co=Math.cos(r),si=Math.sin(r);return unworld({x:c.x+dx*co-dy*si,y:c.y+dx*si+dy*co},this.zoom);};
  CanvasMap.prototype.getBounds=function(){return new Bounds(this.unproject({x:0,y:0}),this.unproject({x:this.w,y:this.h}));};
  CanvasMap.prototype.jumpTo=CanvasMap.prototype.easeTo=CanvasMap.prototype.flyTo=function(o) {
    this._cancelInertia();
    this._glide.dx=0;this._glide.dy=0;this._glide.valid=false;
    if(o.center) this.center=ll(o.center); if(o.zoom!==undefined) this.zoom=Math.max(2,Math.min(24,o.zoom));
    if(o.bearing!==undefined){var previous=this.bearing;this.bearing=((Number(o.bearing)%360)+360)%360;if(previous!==this.bearing)this.fire('rotate',{});}
    this._clamped=false;this.clamp();this.render();this.fire('moveend',{});this.fire('zoomend',{});return this;
  };
  CanvasMap.prototype.clamp=function(){
    if(!this.limits){this._clamped=true;return;}
    var b=this.limits;
    var viewW=this.w||this.el.clientWidth,viewH=this.h||this.el.clientHeight;
    if(!viewW||!viewH){
      this.center.lng=Math.max(b.w,Math.min(b.e,this.center.lng));
      this.center.lat=Math.max(b.s,Math.min(b.n,this.center.lat));
      this._clamped=true;
      return;
    }
    // Keep the whole canvas inside the same maxBounds as MapLibre. If the
    // viewport would be larger than the bounds, zoom in to the fit threshold.
    var nw0=worldWithN([b.w,b.n],512),se0=worldWithN([b.e,b.s],512);
    var width0=Math.max(1,se0.x-nw0.x),height0=Math.max(1,se0.y-nw0.y);
    // Keep a 25% fit margin so the fallback stops zooming out before a
    // renderer or device viewport can expose space beyond any square edge.
    var minZoom=Math.max(2,Math.log(Math.max(viewW/width0,viewH/height0)*1.25)/Math.LN2);
    this.zoom=Math.min(24,Math.max(this.zoom,minZoom));
    var n=512*Math.pow(2,this.zoom);
    var nw=worldWithN([b.w,b.n],n),se=worldWithN([b.e,b.s],n);
    var center=worldWithN(this.center,n);
    center.x=Math.max(nw.x+viewW/2,Math.min(se.x-viewW/2,center.x));
    center.y=Math.max(nw.y+viewH/2,Math.min(se.y-viewH/2,center.y));
    // Correct all four edges symmetrically in geographic coordinates. This
    // also catches any tiny projection rounding at the zoom-out fit threshold.
    var visibleWest=unworld({x:center.x-viewW/2,y:center.y},this.zoom).lng;
    var visibleEast=unworld({x:center.x+viewW/2,y:center.y},this.zoom).lng;
    var visibleNorth=unworld({x:center.x,y:center.y-viewH/2},this.zoom).lat;
    var visibleSouth=unworld({x:center.x,y:center.y+viewH/2},this.zoom).lat;
    if(visibleWest<b.w)center.x=nw.x+viewW/2;
    if(visibleEast>b.e)center.x=se.x-viewW/2;
    if(visibleNorth>b.n)center.y=nw.y+viewH/2;
    if(visibleSouth<b.s)center.y=se.y-viewH/2;
    this.center=unworld(center,this.zoom);
    this._clamped=true;
  };
  CanvasMap.prototype.zoomIn=function(){return this.jumpTo({zoom:this.zoom+1});};
  CanvasMap.prototype.zoomOut=function(){return this.jumpTo({zoom:this.zoom-1});};
  CanvasMap.prototype.fitBounds=function(b,o){
    if(!(b instanceof Bounds)) b=Bounds.convert(b);
    o=o||{};var p=o.padding||0;
    if(typeof p==='number')p={top:p,bottom:p,left:p,right:p};
    var top=p.top||0,bottom=p.bottom||0,left=p.left||0,right=p.right||0;
    var width=Math.max(30,this.w-left-right),height=Math.max(30,this.h-top-bottom),z=Math.min(24,o.maxZoom||24);
    while(z>2){var a=world([b.w,b.n],z),c=world([b.e,b.s],z);if(c.x-a.x<=width&&c.y-a.y<=height)break;z-=0.25;}
    var a=world([b.w,b.n],z),c=world([b.e,b.s],z);
    var center=unworld({x:(a.x+c.x)/2+(right-left)/2,y:(a.y+c.y)/2+(bottom-top)/2},z);
    return this.jumpTo({center:center,zoom:z});
  };
  CanvasMap.prototype.resize=function(){
    var w=this.el.clientWidth,h=this.el.clientHeight;
    if(!w||!h)return this;
    var d=Math.min(2,window.devicePixelRatio||1);
    if(this.w===w&&this.h===h&&this.dpr===d)return this;
    var m=192; // off-screen padding: fewer redraws while dragging
    var vw=w+m*2,vh=h+m*2;
    this.w=w;this.h=h;this.dpr=d;this._viewMargin=m;this._vw=vw;this._vh=vh;
    this._view.width=Math.round(vw*d);this._view.height=Math.round(vh*d);
    this._view.style.left=-m+'px';this._view.style.top=-m+'px';
    this._view.style.width=vw+'px';this._view.style.height=vh+'px';
    this._view.style.transform='translate3d(0px,0px,0)';
    perfLog('DEVICE view='+w+'x'+h+' dpr='+d+' buffer='+this._view.width+'x'+this._view.height);
    this.canvas.width=Math.round(w*d);this.canvas.height=Math.round(h*d);
    this._cancelInertia();
    this._glide.valid=false;this._glide.dx=0;this._glide.dy=0;
    this._panState.valid=false;
    this._clamped=false;this.clamp();this.render();return this;
  };
  CanvasMap.prototype._computePanBounds=function(cWorld,zoom){
    if(!this.limits)return null;
    var b=this.limits,n=512*Math.pow(2,zoom);
    var nw=worldWithN([b.w,b.n],n),se=worldWithN([b.e,b.s],n);
    var hw=this.w/2,hh=this.h/2;
    var minCX=nw.x+hw,maxCX=se.x-hw,minCY=nw.y+hh,maxCY=se.y-hh;
    return {
      minDX:minCX<=maxCX?cWorld.x-maxCX:0,
      maxDX:minCX<=maxCX?cWorld.x-minCX:0,
      minDY:minCY<=maxCY?cWorld.y-maxCY:0,
      maxDY:minCY<=maxCY?cWorld.y-minCY:0
    };
  };
  CanvasMap.prototype.bindInput=function(){
    var self=this,pts={},ptCount=0,drag=null,rect=null,moved=false,pinch=0,pinchAngle=0,samples=[];
    function point(e){return {x:e.clientX-(rect?rect.left:0),y:e.clientY-(rect?rect.top:0)};}
    function distance(){var a=Object.keys(pts);if(a.length<2)return 0;var p=pts[a[0]],q=pts[a[1]];return Math.hypot(p.x-q.x,p.y-q.y);}
    function angle(){var a=Object.keys(pts);if(a.length<2)return 0;var p=pts[a[0]],q=pts[a[1]];return Math.atan2(q.y-p.y,q.x-p.x);}
    function applyPinchGPU(){
      var pv=self._pinchView;if(!pv)return;
      var zScale=Math.pow(2,self.zoom-pv.zoom);
      var rot=(pv.bearing-self.bearing);
      self._view.style.transform='translate3d(0px,0px,0) rotate('+rot+'deg) scale('+zScale+')';
      // Keep DOM markers in sync with the rotating canvas during pinch so they
      // don't lag behind the map rotation.
      for(var i=0;i<self.markers.length;i++){
        self.markers[i].update(function(p){return self.project(p);});
      }
    }
    function sample(t,x,y){
      samples.push({t:t,x:x,y:y});
      while(samples.length>2&&t-samples[0].t>INERTIA_SAMPLE_WINDOW)samples.shift();
      if(samples.length>12)samples.shift();
    }
    this.canvas.addEventListener('pointerdown',function(e){
      self._watch('touch');
      self._cancelInertia();
      self._syncCenterFromGlide();
      samples.length=0;
      rect=self.canvas.getBoundingClientRect();
      var p=point(e);pts[e.pointerId]=p;
      try{self.canvas.setPointerCapture(e.pointerId);}catch(err){}
      var cw=world(self.center,self.zoom);
      drag={p:p,c:cw,bounds:self.bearing===0?self._computePanBounds(cw,self.zoom):null};
      moved=false;pinch=distance();pinchAngle=angle();
      self._interacting=true;self._pinching=pinch>0;
      if(self._pinching&&!self._pinchView){
        self._pinchView={zoom:self.zoom,bearing:self.bearing};
      }
    });
    this.canvas.addEventListener('pointermove',function(e){
      if(!pts[e.pointerId])return;
      var p=point(e);pts[e.pointerId]=p;
      var dist=distance();
      if(dist&&pinch){
        var nextAngle=angle(),delta=(nextAngle-pinchAngle)*RAD_TO_DEG;
        while(delta>180)delta-=360;while(delta<-180)delta+=360;
        self.bearing=(self.bearing-delta+360)%360;
        if(Math.abs(delta)>.05)self.fire('rotate',{});
        self.zoom=Math.max(2,Math.min(24,self.zoom+Math.log(dist/pinch)/Math.LN2));
        pinch=dist;pinchAngle=nextAngle;moved=true;
        self._pinching=true;self._clamped=false;
        if(self._pinchView){applyPinchGPU();}
        else{self.render();}
        return;
      }
      if(!drag)return;
      var dx=p.x-drag.p.x,dy=p.y-drag.p.y;
      if(!moved&&(dx*dx+dy*dy)>16){moved=true;self.fire('dragstart',{});}
      if(moved){
        var g=self._glide;
        if(self.bearing===0){
          if(drag.bounds){
            if(dx<drag.bounds.minDX)dx=drag.bounds.minDX;
            else if(dx>drag.bounds.maxDX)dx=drag.bounds.maxDX;
            if(dy<drag.bounds.minDY)dy=drag.bounds.minDY;
            else if(dy>drag.bounds.maxDY)dy=drag.bounds.maxDY;
          }
          sample(performance.now(),dx,dy);
          // Pure GPU compositor glide inside pre-rendered margin — 0ms JS/Skia per frame.
          if(g.valid&&g.bearing===0&&g.zoom===self.zoom&&g.styleVersion===self._styleVersion){
            var relX=(g.centerX-(drag.c.x-dx)),relY=(g.centerY-(drag.c.y-dy));
            var limit=g.margin-20;
            if(Math.abs(relX)<=limit&&Math.abs(relY)<=limit){
              self._applyGlide(relX,relY);
              return;
            }
          }
          // Crossed margin: sync center and recenter the buffer with fresh margin.
          g.valid=false;g.dx=0;g.dy=0;self._glidePending=null;
          self.center=unworld({x:drag.c.x-dx,y:drag.c.y-dy},self.zoom);
          self._clamped=false;self.render('drag-past-margin');
        } else {
          var rr=self.bearing*DEG_TO_RAD,co=Math.cos(rr),si=Math.sin(rr);
          var wx=dx*co-dy*si,wy=dx*si+dy*co;
          var dScreenX=p.x-drag.p.x,dScreenY=p.y-drag.p.y;
          sample(performance.now(),dScreenX,dScreenY);
          // Pure GPU compositor glide for rotated map too.
          if(g.valid&&g.bearing===self.bearing&&g.zoom===self.zoom&&g.styleVersion===self._styleVersion){
            // Rebase the finger's total displacement against the latest buffer
            // center. After a recenter, drag.p remains the original pointerdown
            // point, so using dScreenX/dScreenY directly would exceed the margin
            // forever and force a full redraw for every subsequent pointermove.
            var targetX=drag.c.x-wx,targetY=drag.c.y-wy;
            var worldDX=g.centerX-targetX,worldDY=g.centerY-targetY;
            var relX=worldDX*co+worldDY*si;
            var relY=-worldDX*si+worldDY*co;
            var rlim=g.margin-20;
            if(Math.abs(relX)<=rlim&&Math.abs(relY)<=rlim){
              self._applyGlide(relX,relY);
              return;
            }
          }
          g.valid=false;g.dx=0;g.dy=0;self._glidePending=null;
          self.center=unworld({x:drag.c.x-wx,y:drag.c.y-wy},self.zoom);
          self._clamped=false;self.render('rotated-drag');
        }
      }
    });
    function end(e){
      if(!pts[e.pointerId])return;
      var p=point(e);delete pts[e.pointerId];
      var remaining=Object.keys(pts).length;
      if(remaining===0){
        var wasPinching=self._pinching;
        var hadGlide=self._glide.dx!==0||self._glide.dy!==0;
        self._interacting=false;self._pinching=false;
        self._pinchView=null;
        if(!moved&&e.type==='pointerup'){
          self.fire('click',{point:p,lngLat:self.unproject(p),originalEvent:e});
          if(self._flushPendingTileRedraw())self.render();
        } else {
          var fling=false;
          if(!wasPinching&&e.type==='pointerup'&&samples.length>=2){
            var nowT=performance.now(),lastS=samples[samples.length-1];
            if(nowT-lastS.t<=100){
              var firstS=samples[0],dt=lastS.t-firstS.t;
              if(dt>=20)fling=self._startInertia((lastS.x-firstS.x)/dt,(lastS.y-firstS.y)/dt);
            }
          }
          if(!fling){
            if(hadGlide)self._syncCenterFromGlide();
            var hadTileUpdates=self._flushPendingTileRedraw();
            if(wasPinching||self._panSubpixelDirty||hadGlide||hadTileUpdates){
              self._panSubpixelDirty=false;
              if(wasPinching){self._panState.valid=false;self._glide.valid=false;}
              self.render();
            }
            self.fire('moveend',{});self.fire('zoomend',{});
          }
        }
        drag=null;pinch=0;rect=null;
      } else {
        pinch=distance();pinchAngle=angle();
        if(pinch===0){
          self._pinching=false;self._pinchView=null;
          self._syncCenterFromGlide();
          samples.length=0;
          var remKey=Object.keys(pts)[0],rcw=world(self.center,self.zoom);
          drag={p:pts[remKey],c:rcw,bounds:self.bearing===0?self._computePanBounds(rcw,self.zoom):null};
          self.render();
        } else {
          self._pinching=true;
          if(!self._pinchView)self._pinchView={zoom:self.zoom,bearing:self.bearing};
        }
      }
    }
    this.canvas.addEventListener('pointerup',end);this.canvas.addEventListener('pointercancel',end);
    this.canvas.addEventListener('wheel',function(e){e.preventDefault();self._wheelZoom(e);},{passive:false});
    window.addEventListener('resize',function(){self.resize();});
  };
  // Zoom toward the cursor. Scale the already-drawn canvas while the wheel is
  // moving, and repaint sharply only when it pauses (or has scaled too far).
  CanvasMap.prototype._wheelZoom=function(e){
    var self=this;
    this._watch('wheel');
    this._cancelInertia();
    this._syncCenterFromGlide();
    var px=e.deltaY*(e.deltaMode===1?40:e.deltaMode===2?800:1);
    var dz=Math.max(-0.5,Math.min(0.5,-px*(e.ctrlKey?0.01:1/300)));
    var rect=this.canvas.getBoundingClientRect();
    var p={x:e.clientX-rect.left,y:e.clientY-rect.top};
    var anchor=this.unproject(p);
    this.zoom=Math.max(2,Math.min(24,this.zoom+dz));
    var a=world(anchor,this.zoom),r=this.bearing*DEG_TO_RAD,co=Math.cos(r),si=Math.sin(r);
    var ox=p.x-this.w/2,oy=p.y-this.h/2;
    this.center=unworld({x:a.x-(ox*co-oy*si),y:a.y-(ox*si+oy*co)},this.zoom);
    this._clamped=false;this.clamp();
    this._glide.valid=false;
    var d=this._drawn;
    if(d){
      var now=world(this.center,d.zoom),was=world(d.center,d.zoom);
      var wx=now.x-was.x,wy=now.y-was.y,k=Math.pow(2,this.zoom-d.zoom);
      var sx=wx*co+wy*si,sy=-wx*si+wy*co;
      this._view.style.transform='translate3d('+(-sx*k)+'px,'+(-sy*k)+'px,0) scale('+k+')';
      for(var i=0;i<this.markers.length;i++)this.markers[i].update(function(q){return self.project(q);});
    }
    if(!d||Math.abs(this.zoom-d.zoom)>0.6)this.render('wheel-zooming');
    clearTimeout(this._wheelTimer);
    this._wheelTimer=setTimeout(function(){self.render('wheel-end');self.fire('moveend',{});self.fire('zoomend',{});},120);
  };
  // Measures real frame gaps during a gesture. This also catches GPU/raster
  // stalls that the JavaScript timings inside draw() cannot see.
  CanvasMap.prototype._watch=function(kind){
    this._watchUntil=performance.now()+300;
    if(!PERF||this._watching)return;
    this._watching=true;
    var self=this,start=performance.now(),prev=start,frames=0,janks=0,worst=0;
    this._pGlides=0;this._pDraws=0;
    function tick(){
      var t=performance.now(),gap=t-prev;prev=t;frames++;
      if(gap>worst)worst=gap;
      if(gap>JANK_MS){janks++;perfStat('jankGap',gap);perfLog('JANK gap='+ms(gap)+'ms during='+kind+' zoom='+self.zoom.toFixed(2));}
      if(self._interacting||self._inertia||t<self._watchUntil){requestAnimationFrame(tick);return;}
      self._watching=false;
      perfLog('GESTURE '+kind+' fps='+ms(frames*1000/Math.max(1,t-start))+' jankFrames='+janks+'/'+frames+' worstGap='+ms(worst)+'ms fullRedraws='+self._pDraws+' cheapGlides='+self._pGlides);
    }
    requestAnimationFrame(tick);
  };
  CanvasMap.prototype.render=function(why){
    var self=this;
    if(PERF)this._pWhy[why||'other']=1;
    if(this.frame)return;
    var queued=performance.now();
    this.frame=requestAnimationFrame(function(){
      self.frame=0;
      var wait=performance.now()-queued;
      if(wait>JANK_MS)perfLog('BLOCKED redraw waited '+ms(wait)+'ms for the main thread');
      self.draw();
    });
  };
  CanvasMap.prototype._touchLRU=function(order,key){
    var idx=order.indexOf(key);
    if(idx>=0){if(idx!==order.length-1){order.splice(idx,1);order.push(key);}}
    else order.push(key);
  };
  CanvasMap.prototype.tile=function(z,x,y){
    var self=this,key='v'+z+'/'+x+'/'+y;
    if(this.cache[key]!==undefined){
      if(this.cache[key])this._touchLRU(this.tileOrder,key);
      return this.cache[key];
    }
    if(!this.pending[key]&&this.archive){
      this.pending[key]=true;
      var asked=performance.now();
      this.archive.getZxy(z,x,y).then(function(t){
        if(!t){self.cache[key]=false;delete self.pending[key];return;}
        var got=performance.now();
        decodeTileAsync(t.data,function(decoded,decodeMs,workerUsed,decodeError){
          var decodeDeliveryMs=performance.now()-got;
          perfStat('tileFetch',got-asked);
          perfStat(workerUsed?'tileDecodeWorker':'tileDecodeMain',decodeMs);
          if(workerUsed)perfStat('tileDecodeDelivery',decodeDeliveryMs);
          if(decodeError){
            console.warn('[Atlas Canvas] tile decode '+key+': '+decodeError.message);
            self.cache[key]=false;delete self.pending[key];return;
          }
          self.cache[key]=decoded;
          if(decodeMs>SLOW_DRAW_MS)perfLog('SLOWDECODE '+key+' decode='+ms(decodeMs)+'ms thread='+(workerUsed?'worker':'main')+' size='+Math.round(t.data.byteLength/1024)+'KB');
          self._touchLRU(self.tileOrder,key);
          delete self.pending[key];
          if(DEBUG)console.log('[canvas] decoded tile',key,workerUsed?'(worker)':'(main)');
          // Don't interrupt a live gesture with a full geometry rebuild. The
          // visible buffer remains a coherent snapshot until the gesture ends.
          if(self._interacting||self._inertia){
            self._tilesPendingRedraw=true;
          }else{
            // A newly decoded tile may occupy pixels inside the old pan buffer,
            // not just an exposed edge, so rebuild the base buffer once.
            self._glide.valid=false;
            self._panState.valid=false;
            self.render('tile-loaded');
          }
          while(self.tileOrder.length>MAX_DECODED_TILES){
            var oldKey=self.tileOrder.shift();
            delete self.cache[oldKey];
            delete self.pending[oldKey];
            if(self.tileBitmaps[oldKey]){
              delete self.tileBitmaps[oldKey];
              var bi=self.tileBitmapOrder.indexOf(oldKey);
              if(bi>=0)self.tileBitmapOrder.splice(bi,1);
            }
            delete self._symCache[oldKey];
          }
        });
      }).catch(function(e){delete self.pending[key];console.warn('[Atlas Canvas] '+e.message);});
    }
    return null;
  };
  CanvasMap.prototype._flushPendingTileRedraw=function(){
    if(!this._tilesPendingRedraw)return false;
    this._tilesPendingRedraw=false;
    this._glide.valid=false;
    this._panState.valid=false;
    return true;
  };
  CanvasMap.prototype._getTileSymbols=function(key,data,z,zoomKey){
    var cached=this._symCache[key];
    if(cached&&cached.styleVersion===this._styleVersion&&cached.zoomKey===zoomKey)return cached.symbols;
    var symStart=performance.now();
    this._syncLayerLists();
    var symLayers=this._omtSymLayers,symbols=[];
    var i,j,l,fs,f,p;
    for(i=0;i<symLayers.length;i++){
      l=symLayers[i];
      if(!this.layerVisibleAt(l,zoomKey)||!l.layout||!l.layout['text-field'])continue;
      fs=data[l['source-layer']];
      if(!fs||!fs.length)continue;
      p=l.paint||{};
      var isLinePlacement=l.layout['symbol-placement']==='line';
      var isDistrict=l.id==='district-label-points';
      var isOfflineLayer=l.id==='places-labels';
      var textField=l.layout['text-field'];
      for(j=0;j<fs.length;j++){
        f=fs[j];
        if(!f.paths[0]||!f.paths[0][0])continue;
        if(!cachedFilterMatch(f,l,z))continue;
        var spath=f.paths[0],spt=spath[Math.floor(spath.length/2)];
        var text=expr(textField,f.properties,zoomKey,f.type);
        var hasText=typeof text==='string'&&!!text;
        var icon=l.layout['icon-image']?expr(l.layout['icon-image'],f.properties,zoomKey,f.type):null;
        if(!hasText&&!icon)continue;
        var textLower=hasText?text.trim().toLocaleLowerCase():'';
        var iconSize=icon?(Number(expr(l.layout['icon-size'],f.properties,zoomKey,f.type))||1):1;
        var textSize=hasText?(Number(expr(l.layout['text-size'],f.properties,zoomKey,f.type))||11):11;
        if(isDistrict)textSize*=1.3;
        var labelRadius=hasText?Math.min(160,Math.max(24,textLower.length*8)):0;
        symbols.push({
          layerId:l.id,
          normX:spt[0]/f.extent,
          normY:spt[1]/f.extent,
          text:hasText?text:'',
          textLower:textLower,
          labelPrefix:hasText?textLower+'|':'',
          labelRadius:labelRadius,
          labelRadiusSq:labelRadius*labelRadius,
          labelReach:labelRadius?Math.ceil(labelRadius/32):0,
          traceTarget:hasText?getTraceTarget(textLower):'',
          textSize:textSize,
          textColor:p['text-color']||'#333',
          haloColor:p['text-halo-color']||'#fff',
          haloWidth:isDistrict?3.5:2.5,
          icon:icon,
          iconSize:iconSize,
          isLine:isLinePlacement,
          isOfflineLayer:isOfflineLayer,
          props:f.properties,
          textField:textField
        });
      }
    }
    this._symCache[key]={styleVersion:this._styleVersion,zoomKey:zoomKey,symbols:symbols};
    this._pSymMs+=performance.now()-symStart;
    return symbols;
  };
  CanvasMap.prototype._getLabelSprite=function(text,textSize,textColor,haloColor,haloWidth,dpr){
    if(this._labelSpriteDpr!==dpr){
      this._labelSprites={};this._labelSpriteOrder=[];this._labelSpriteDpr=dpr;
    }
    var key=textSize+'|'+textColor+'|'+haloColor+'|'+haloWidth+'|'+text;
    var cached=this._labelSprites[key];
    if(cached){this._touchLRU(this._labelSpriteOrder,key);return cached;}
    var cv=document.createElement('canvas');
    var lctx=cv.getContext('2d');
    var fontStr=textSize+'px sans-serif';
    lctx.font=fontStr;
    var tw=lctx.measureText(text).width;
    var w=Math.max(4,Math.ceil(tw+haloWidth*2+10));
    var h=Math.max(4,Math.ceil(textSize*2.1+haloWidth*2+10));
    var pw=Math.round(w*dpr),ph=Math.round(h*dpr);
    cv.width=pw;cv.height=ph;
    lctx.setTransform(dpr,0,0,dpr,0,0);
    lctx.font=fontStr;
    lctx.textAlign='center';
    lctx.textBaseline='alphabetic';
    lctx.lineJoin='round';
    lctx.miterLimit=2;
    var ax=w/2,ay=h/2;
    lctx.strokeStyle=haloColor;
    lctx.lineWidth=haloWidth;
    lctx.strokeText(text,ax,ay);
    lctx.fillStyle=textColor;
    lctx.fillText(text,ax,ay);
    var entry={canvas:cv,w:w,h:h,anchorX:ax,anchorY:ay};
    this._labelSprites[key]=entry;
    this._touchLRU(this._labelSpriteOrder,key);
    while(this._labelSpriteOrder.length>MAX_LABEL_SPRITES){
      delete this._labelSprites[this._labelSpriteOrder.shift()];
    }
    return entry;
  };
  CanvasMap.prototype._drawVectorGeomLayerSet=function(targetCtx,data,z,paintZoom,size,clipMinX,clipMinY,clipMaxX,clipMaxY,usePathCache){
    var geomLayers=this._omtGeomLayers;
    var i,j,l,fs,f,p,color,shape,opacity,lineWidth,dash,hadDash;
    var doCull=clipMinX!==undefined;
    var lastStroke='',lastFill='',lastLW=-1,lastAlpha=1;
    targetCtx.lineJoin='round';targetCtx.lineCap='round';
    for(i=0;i<geomLayers.length;i++){
      l=geomLayers[i];
      if(!this.layerVisibleAt(l,paintZoom))continue;
      fs=data[l['source-layer']];
      if(!fs||!fs.length)continue;
      p=l.paint||{};
      var isLine=l.type==='line',isFill=l.type==='fill',isCircle=l.type==='circle';
      var colorSpec=p[l.type+'-color'],opSpec=p[l.type+'-opacity'];
      var colorIsConst=typeof colorSpec!=='object'||colorSpec===null;
      var opIsConst=typeof opSpec!=='object'||opSpec===null;
      var lwSpec=isLine?p['line-width']:undefined;
      var lwIsConst=typeof lwSpec!=='object'||lwSpec===null;
      var dashSpec=isLine?p['line-dasharray']:undefined;
      var isDetailStreet=isLine&&l['source-layer']==='streets'&&(l.id==='streets-residential'||l.id==='streets-unclassified'||l.id==='streets-pedestrian');
      var constDash=Array.isArray(dashSpec)?dashSpec:null;
      var hasStopsDash=dashSpec&&!Array.isArray(dashSpec)&&dashSpec.stops;
      var minFeatPad=isLine?20:4;
      for(j=0;j<fs.length;j++){
        f=fs[j];
        if((isFill&&f.type!==3)||(isLine&&f.type===1)||(isCircle&&f.type!==1))continue;
        if(doCull){
          var box=featureBBox(f);
          if(!box)continue;
          var invScale=f.extent/size;
          var pad=minFeatPad*invScale;
          if(box[2]+pad<clipMinX*invScale||box[0]-pad>clipMaxX*invScale||box[3]+pad<clipMinY*invScale||box[1]-pad>clipMaxY*invScale)continue;
        }
        if(!cachedFilterMatch(f,l,z))continue;
        color=colorIsConst?colorSpec:expr(colorSpec,f.properties,paintZoom,f.type);
        if(!color)continue;
        opacity=opIsConst?opSpec:expr(opSpec,f.properties,paintZoom,f.type);
        if(opacity===0)continue;
        var effAlpha=(opacity===undefined||opacity===1)?1:opacity;
        shape=(usePathCache&&!isCircle)?cachedMvtPath(f,size,isFill):null;
        if(!shape){
          targetCtx.beginPath();
          var invExt=size/f.extent;
          for(var pi=0;pi<f.paths.length;pi++){
            var path=f.paths[pi];
            for(var ki=0;ki<path.length;ki++){
              var pt=path[ki],px=pt[0]*invExt,py=pt[1]*invExt;
              if(isCircle){targetCtx.moveTo(px+2,py);targetCtx.arc(px,py,2,0,Math.PI*2);}
              else if(!ki)targetCtx.moveTo(px,py);
              else targetCtx.lineTo(px,py);
            }
            if(isFill)targetCtx.closePath();
          }
        }
        if(lastAlpha!==effAlpha){targetCtx.globalAlpha=effAlpha;lastAlpha=effAlpha;}
        if(isLine){
          lineWidth=Number(lwIsConst?lwSpec:expr(lwSpec,f.properties,paintZoom,f.type))||1;
          if(isDetailStreet&&lineWidth<1)lineWidth=1;
          if(lastStroke!==color){targetCtx.strokeStyle=color;lastStroke=color;}
          if(lastLW!==lineWidth){targetCtx.lineWidth=lineWidth;lastLW=lineWidth;}
          dash=constDash||(hasStopsDash?expr(dashSpec,f.properties,paintZoom,f.type):null);
          hadDash=Array.isArray(dash);
          if(hadDash){
            var scaledDash=[];
            for(var di=0;di<dash.length;di++)scaledDash.push(Number(dash[di])*lineWidth);
            targetCtx.setLineDash(scaledDash);
          }
          if(shape)targetCtx.stroke(shape);else targetCtx.stroke();
          if(hadDash)targetCtx.setLineDash([]);
        } else {
          if(lastFill!==color){targetCtx.fillStyle=color;lastFill=color;}
          if(shape)targetCtx.fill(shape,'evenodd');else targetCtx.fill('evenodd');
        }
      }
    }
    if(lastAlpha!==1)targetCtx.globalAlpha=1;
  };
  CanvasMap.prototype._evictTileBitmaps=function(){
    var totalPx=0,i;
    for(i=0;i<this.tileBitmapOrder.length;i++){
      var e=this.tileBitmaps[this.tileBitmapOrder[i]];
      if(e)totalPx+=e.px;
    }
    while(this.tileBitmapOrder.length>MAX_TILE_BITMAPS||totalPx>MAX_TILE_BITMAP_PIXELS){
      var evictKey=this.tileBitmapOrder[0];
      var ev=this.tileBitmaps[evictKey];
      // Oldest first: once we reach a bitmap still on screen, stop evicting.
      if(ev&&ev.frame>=this._frameId-1)break;
      this.tileBitmapOrder.shift();
      if(ev)totalPx-=ev.px;
      delete this.tileBitmaps[evictKey];
    }
  };
  CanvasMap.prototype._buildTileBitmap=function(key,data,z,zoomKey,size,reuseEntry){
    var buildStart=performance.now();
    this._syncLayerLists();
    var bmW=Math.max(1,Math.round(size*(this.dpr||1)));
    var bmCanvas=(reuseEntry&&reuseEntry.canvas)||document.createElement('canvas');
    if(bmCanvas.width!==bmW||bmCanvas.height!==bmW){bmCanvas.width=bmW;bmCanvas.height=bmW;}
    var bctx=reuseEntry&&reuseEntry.ctx;
    if(!bctx){
      try { bctx=bmCanvas.getContext('2d',{alpha:false})||bmCanvas.getContext('2d'); }
      catch(e) { bctx=bmCanvas.getContext('2d'); }
    }
    bctx.setTransform(bmW/size,0,0,bmW/size,0,0);
    bctx.fillStyle=this._bgColor;
    bctx.fillRect(0,0,size,size);
    this._drawVectorGeomLayerSet(bctx,data,z,zoomKey,size,undefined,undefined,undefined,undefined,true);
    this._pBuilds++;this._pBuildMs+=performance.now()-buildStart;
    var symbols=this._getTileSymbols(key,data,z,zoomKey);
    var entry={canvas:bmCanvas,ctx:bctx,styleVersion:this._styleVersion,zoomKey:zoomKey,size:size,px:bmW*bmW,symbols:symbols,frame:this._frameId};
    this.tileBitmaps[key]=entry;
    this._touchLRU(this.tileBitmapOrder,key);
    this._evictTileBitmaps();
    return entry;
  };
  CanvasMap.prototype._ensurePanCanvas=function(w,h,dpr){
    var pw=Math.max(1,Math.round(w*dpr)),ph=Math.max(1,Math.round(h*dpr));
    if(!this._panCanvas){
      this._panCanvas=document.createElement('canvas');
      try{this._panCtx=this._panCanvas.getContext('2d',{alpha:false})||this._panCanvas.getContext('2d');}
      catch(e){this._panCtx=this._panCanvas.getContext('2d');}
    }
    if(!this._panSwap){
      this._panSwap=document.createElement('canvas');
      try{this._panSwapCtx=this._panSwap.getContext('2d',{alpha:false})||this._panSwap.getContext('2d');}
      catch(e){this._panSwapCtx=this._panSwap.getContext('2d');}
    }
    if(this._panCanvas.width!==pw||this._panCanvas.height!==ph){
      this._panCanvas.width=pw;this._panCanvas.height=ph;
      this._panSwap.width=pw;this._panSwap.height=ph;
      this._panState.valid=false;
    }
  };
  function inverseRotatedBounds(x0,y0,x1,y1,cx,cy,angle){
    if(!angle)return {minX:x0,minY:y0,maxX:x1,maxY:y1};
    var co=Math.cos(angle),si=Math.sin(angle);
    var corners=[[x0,y0],[x1,y0],[x1,y1],[x0,y1]];
    var minX=Infinity,minY=Infinity,maxX=-Infinity,maxY=-Infinity;
    for(var i=0;i<4;i++){
      var dx=corners[i][0]-cx,dy=corners[i][1]-cy;
      var x=cx+dx*co+dy*si,y=cy-dx*si+dy*co;
      if(x<minX)minX=x;if(x>maxX)maxX=x;
      if(y<minY)minY=y;if(y>maxY)maxY=y;
    }
    return {minX:minX,minY:minY,maxX:maxX,maxY:maxY};
  }
  CanvasMap.prototype._paintVectorRect=function(pctx,tiles,z,zoom,size,dpr,margin,rx,ry,rw,rh,hasBearing,br,w,h){
    if(rw<=0||rh<=0)return;
    pctx.save();
    pctx.setTransform(dpr,0,0,dpr,margin*dpr,margin*dpr);
    // The dirty rectangle is in the pan buffer's screen coordinate system.
    // Keep this clip fixed while the map-space geometry is rotated underneath it.
    pctx.beginPath();
    pctx.rect(rx,ry,rw,rh);
    pctx.clip();
    pctx.fillStyle=this._bgColor;
    pctx.fillRect(rx,ry,rw,rh);
    if(hasBearing){pctx.translate(w/2,h/2);pctx.rotate(br);pctx.translate(-w/2,-h/2);}
    var bounds=inverseRotatedBounds(rx,ry,rx+rw,ry+rh,w/2,h/2,hasBearing?br:0);
    for(var i=0;i<tiles.length;i++){
      var t=tiles[i];
      var tx0=Math.max(bounds.minX,t.x),ty0=Math.max(bounds.minY,t.y);
      var tx1=Math.min(bounds.maxX,t.x+size),ty1=Math.min(bounds.maxY,t.y+size);
      if(tx1<=tx0||ty1<=ty0)continue;
      pctx.save();
      pctx.translate(t.x,t.y);
      pctx.beginPath();
      pctx.rect(tx0-t.x,ty0-t.y,tx1-tx0,ty1-ty0);
      pctx.clip();
      this._drawVectorGeomLayerSet(pctx,t.data,z,zoom,size,tx0-t.x,ty0-t.y,tx1-t.x,ty1-t.y,true);
      pctx.restore();
    }
    pctx.restore();
  };
  CanvasMap.prototype._renderDirectPanBuffer=function(ctx,tiles,tileSetKey,size,zoom,z,w,h,vw,vh,margin,dpr,centerW,hasBearing,br){
    this._ensurePanCanvas(vw,vh,dpr);
    var panCanvas=this._panCanvas,st=this._panState;
    var pw=panCanvas.width,ph=panCanvas.height;
    var pctx=this._panCtx;
    var minX=-margin,minY=-margin,maxX=w+margin,maxY=h+margin;
    // During active pinch at high zoom, smoothly scale the crisp cached buffer.
    if(this._pinching&&st.valid&&st.styleVersion===this._styleVersion&&st.w===vw&&st.h===vh&&st.dpr===dpr&&st.tileSetKey===tileSetKey){
      var zScale=Math.pow(2,zoom-st.zoom);
      var oldN=512*Math.pow(2,st.zoom),curN=512*Math.pow(2,zoom);
      var curInOldX=centerW.x*(oldN/curN),curInOldY=centerW.y*(oldN/curN);
      var shiftX=(st.centerX-curInOldX)*zScale,shiftY=(st.centerY-curInOldY)*zScale;
      ctx.save();
      ctx.setTransform(dpr,0,0,dpr,margin*dpr,margin*dpr);
      ctx.fillStyle=this._bgColor;
      ctx.fillRect(minX,minY,vw,vh);
      ctx.translate(w/2+shiftX,h/2+shiftY);
      if(br-(-st.bearing*DEG_TO_RAD))ctx.rotate(br-(-st.bearing*DEG_TO_RAD));
      ctx.scale(zScale,zScale);
      this._pMode='vector-pinch';
      ctx.drawImage(panCanvas,-vw/2,-vh/2,vw,vh);
      ctx.restore();
      return;
    }
    var canShift=st.valid&&st.hasBearing===hasBearing&&st.zoom===zoom&&st.bearing===this.bearing&&st.styleVersion===this._styleVersion&&st.w===vw&&st.h===vh&&st.dpr===dpr;
    if(canShift){
      var worldDX=st.centerX-centerW.x,worldDY=st.centerY-centerW.y;
      var rotCo=hasBearing?Math.cos(br):1,rotSi=hasBearing?Math.sin(br):0;
      var exactDX=(worldDX*rotCo-worldDY*rotSi)*dpr;
      var exactDY=(worldDX*rotSi+worldDY*rotCo)*dpr;
      var pxDX=Math.round(exactDX),pxDY=Math.round(exactDY);
      if(Math.abs(pxDX)<pw*0.6&&Math.abs(pxDY)<ph*0.6){
        this._panSubpixelDirty=Math.abs(exactDX-pxDX)>0.05||Math.abs(exactDY-pxDY)>0.05;
        if(pxDX!==0||pxDY!==0){
          // Copy through swap canvas so overlapping regions never corrupt on older Skia.
          var swap=this._panSwap,sctx=this._panSwapCtx;
          sctx.setTransform(1,0,0,1,0,0);
          sctx.fillStyle=this._bgColor;
          sctx.fillRect(0,0,pw,ph);
          sctx.drawImage(panCanvas,pxDX,pxDY);
          this._panCanvas=swap;this._panSwap=panCanvas;
          this._panCtx=sctx;this._panSwapCtx=pctx;
          panCanvas=this._panCanvas;pctx=this._panCtx;
          // Convert the rounded screen-space copy back into world-space center
          // movement so subsequent subpixel shifts remain stable when rotated.
          var roundedX=pxDX/dpr,roundedY=pxDY/dpr;
          st.centerX-=roundedX*rotCo+roundedY*rotSi;
          st.centerY-=(-roundedX*rotSi+roundedY*rotCo);
          var pad=2/dpr;
          var dxCss=roundedX,dyCss=roundedY;
          // Only the newly exposed edge strips are vector-rasterized. This path
          // now also works for rotated maps instead of forcing vector-FULL.
          if(dxCss>0){
            this._paintVectorRect(pctx,tiles,z,zoom,size,dpr,margin,minX,minY,dxCss+pad,vh,hasBearing,br,w,h);
          } else if(dxCss<0){
            this._paintVectorRect(pctx,tiles,z,zoom,size,dpr,margin,maxX+dxCss-pad,minY,-dxCss+pad,vh,hasBearing,br,w,h);
          }
          if(dyCss>0){
            var hx0=dxCss>0?minX+dxCss:minX,hx1=dxCss<0?maxX+dxCss:maxX;
            this._paintVectorRect(pctx,tiles,z,zoom,size,dpr,margin,hx0,minY,hx1-hx0,dyCss+pad,hasBearing,br,w,h);
          } else if(dyCss<0){
            var bx0=dxCss>0?minX+dxCss:minX,bx1=dxCss<0?maxX+dxCss:maxX;
            this._paintVectorRect(pctx,tiles,z,zoom,size,dpr,margin,bx0,maxY+dyCss-pad,bx1-bx0,-dyCss+pad,hasBearing,br,w,h);
          }
        }
        st.tileSetKey=tileSetKey;
        this._pMode='vector-strips';
        ctx.setTransform(1,0,0,1,0,0);
        ctx.drawImage(panCanvas,0,0);
        ctx.setTransform(dpr,0,0,dpr,margin*dpr,margin*dpr);
        return;
      }
    }
    // Full crisp native-DPR vector redraw into the pan buffer.
    this._pMode='vector-FULL';
    pctx.save();
    pctx.setTransform(dpr,0,0,dpr,margin*dpr,margin*dpr);
    pctx.fillStyle=this._bgColor;
    pctx.fillRect(minX,minY,vw,vh);
    if(hasBearing){
      pctx.translate(w/2,h/2);
      pctx.rotate(br);
      pctx.translate(-w/2,-h/2);
    }
    // Rotating the viewport expands its axis-aligned map-space bounds. Cull
    // against that conservative box rather than processing every feature in
    // every visible tile on each redraw.
    var geomBounds=inverseRotatedBounds(minX,minY,maxX,maxY,w/2,h/2,hasBearing?br:0);
    for(var ti=0;ti<tiles.length;ti++){
      var t=tiles[ti];
      var cx0=Math.max(0,geomBounds.minX-t.x),cy0=Math.max(0,geomBounds.minY-t.y);
      var cx1=Math.min(size,geomBounds.maxX-t.x),cy1=Math.min(size,geomBounds.maxY-t.y);
      if(cx1<=cx0||cy1<=cy0)continue;
      pctx.save();
      pctx.translate(t.x,t.y);
      pctx.beginPath();
      pctx.rect(cx0,cy0,cx1-cx0,cy1-cy0);
      pctx.clip();
      this._drawVectorGeomLayerSet(pctx,t.data,z,zoom,size,cx0,cy0,cx1,cy1,true);
      pctx.restore();
    }
    pctx.restore();
    st.valid=true;st.zoom=zoom;st.bearing=this.bearing;st.hasBearing=hasBearing;
    st.styleVersion=this._styleVersion;st.w=vw;st.h=vh;st.dpr=dpr;
    st.centerX=centerW.x;st.centerY=centerW.y;st.tileSetKey=tileSetKey;
    this._panSubpixelDirty=false;
    ctx.setTransform(1,0,0,1,0,0);
    ctx.drawImage(panCanvas,0,0);
    ctx.setTransform(dpr,0,0,dpr,margin*dpr,margin*dpr);
  };
  CanvasMap.prototype.draw=function(){
    var ctx=this._vctx;if(!ctx||!this.w||!this.h)return;
    var pStart=performance.now();
    this._pBuilds=0;this._pBuildMs=0;this._pSymMs=0;this._pMode='bitmap';this._pDraws++;
    // Bake any in-flight glide offset into the center so an async redraw (tile
    // load, style change) keeps the map at its current visual position.
    this._syncCenterFromGlide();
    this._glide.dx=0;this._glide.dy=0;this._glidePending=null;
    this._view.style.transform='translate3d(0px,0px,0)';
    // Reapply the geographic cap only when center/zoom/resize invalidated it.
    if(!this._clamped)this.clamp();
    this._syncLayerLists();
    this.hits.length=0;
    this._frameId++;
    var self=this,w=this.w,h=this.h,halfW=w/2,halfH=h/2;
    var margin=this._viewMargin||0,vw=this._vw||w,vh=this._vh||h;
    var minVX=-margin,minVY=-margin,maxVX=w+margin,maxVY=h+margin;
    var zoom=this.zoom,worldN=512*Math.pow(2,zoom);
    var centerW=worldWithN(this.center,worldN);
    var bearing=this.bearing;
    if(bearing<0.01||bearing>359.99){bearing=0;this.bearing=0;}
    var hasBearing=bearing!==0;
    var br=-bearing*DEG_TO_RAD,bco=hasBearing?Math.cos(br):1,bsi=hasBearing?Math.sin(br):0;
    // Project an already-cached world [x,y] (no per-point Mercator trig).
    function projWorld(a){
      var dx=a[0]-centerW.x,dy=a[1]-centerW.y;
      if(!hasBearing)return {x:dx+halfW,y:dy+halfH};
      return {x:dx*bco-dy*bsi+halfW,y:dx*bsi+dy*bco+halfH};
    }

    var placeLabelPositions=Object.create(null),placeLabelCell=32;
    var offlinePlaceLabelPositions=[],offlinePlaceGrid=Object.create(null),offlinePlaceCell=28,offlinePlaceCellSq=offlinePlaceCell*offlinePlaceCell;
    if(zoom>=this.placeLabelMinZoom){
      var offlinePlaceSource=this.sources['places-labels'];
      var offlinePlaceFeatures=offlinePlaceSource&&offlinePlaceSource.data&&offlinePlaceSource.data.features||[];
      if(offlinePlaceFeatures.length){
        var offlineBounds=this.getBounds(),offlineMargin=0.002;
        var minW=offlineBounds.w-offlineMargin,maxE=offlineBounds.e+offlineMargin;
        var minS=offlineBounds.s-offlineMargin,maxN=offlineBounds.n+offlineMargin;
        for(var opi=0;opi<offlinePlaceFeatures.length;opi++){
          var offlineGeometry=offlinePlaceFeatures[opi].geometry;
          if(offlineGeometry&&offlineGeometry.type==='Point'){
            var offlineCoord=offlineGeometry.coordinates;
            if(offlineCoord[0]<minW||offlineCoord[0]>maxE||offlineCoord[1]<minS||offlineCoord[1]>maxN)continue;
            var offlinePoint=projWorld(worldPtFor(offlineCoord,worldN)),offlineGX=Math.floor(offlinePoint.x/offlinePlaceCell),offlineGY=Math.floor(offlinePoint.y/offlinePlaceCell);
            (offlinePlaceGrid[offlineGX+'|'+offlineGY]||(offlinePlaceGrid[offlineGX+'|'+offlineGY]=[])).push(offlinePoint);
          }
        }
      }
    }
    function isNearOfflinePlace(x,y){
      var gx=Math.floor(x/offlinePlaceCell),gy=Math.floor(y/offlinePlaceCell);
      for(var ox=-1;ox<=1;ox++)for(var oy=-1;oy<=1;oy++){
        var nearby=offlinePlaceGrid[(gx+ox)+'|'+(gy+oy)];
        if(nearby)for(var i=0;i<nearby.length;i++){
          var dx=nearby[i].x-x,dy=nearby[i].y-y;
          if(dx*dx+dy*dy<offlinePlaceCellSq)return true;
        }
      }
      return false;
    }
    function isOverlappingOfflinePlaceLabel(x,y){
      for(var i=0;i<offlinePlaceLabelPositions.length;i++){
        var dx=offlinePlaceLabelPositions[i].x-x,dy=offlinePlaceLabelPositions[i].y-y;
        if(dx*dx+dy*dy<1024)return true;
      }
      offlinePlaceLabelPositions.push({x:x,y:y});
      return false;
    }
    var duplicateReports=this._placeLabelDuplicateReports||(this._placeLabelDuplicateReports=Object.create(null));
    var duplicateReportCount=this._placeLabelDuplicateReportCount||0;
    var khalifaTraceReports=this._khalifaTraceReports||(this._khalifaTraceReports=Object.create(null));
    var khalifaTraceCount=this._khalifaTraceCount||0;
    function traceNamedPlaceLabel(target,text,layerId,x,y,action,properties,textField){
      if(!DEBUG||!target||khalifaTraceCount>=50)return;
      var geo=self.unproject({x:x,y:y}),point=geo.lat.toFixed(5)+','+geo.lng.toFixed(5);
      var key=target+'|'+layerId+'|'+text+'|'+point+'|'+action;
      if(khalifaTraceReports[key])return;
      khalifaTraceReports[key]=true;khalifaTraceCount++;
      var sourceNames={};
      ['name_en','name:en','name_fr','name:fr','name:latin','name_int','name','name_ar','name:ar','name:nonlatin','en','fr','ar'].forEach(function(k){
        if(properties&&properties[k]!==undefined)sourceNames[k]=properties[k];
      });
      console.warn('[Atlas Canvas] '+target+' label trace '+JSON.stringify({name:text,layer:layerId,action:action,lat:geo.lat.toFixed(6),lon:geo.lng.toFixed(6),textField:textField,sourceNames:sourceNames}));
    }
    function isOverlappingPlaceLabel(nameLower,rawText,x,y,layerId,prefixKey,radiusSq,reach){
      if(!nameLower)return false;
      if(radiusSq===undefined){
        var r0=Math.min(160,Math.max(24,nameLower.length*8));
        radiusSq=r0*r0;prefixKey=nameLower+'|';reach=Math.ceil(r0/placeLabelCell);
      }
      var gx=Math.floor(x/placeLabelCell),gy=Math.floor(y/placeLabelCell);
      for(var ox=-reach;ox<=reach;ox++)for(var oy=-reach;oy<=reach;oy++){
        var nearby=placeLabelPositions[prefixKey+(gx+ox)+'|'+(gy+oy)];
        if(nearby)for(var i=0;i<nearby.length;i++){
          var dx=nearby[i].x-x,dy=nearby[i].y-y;
          var distSq=dx*dx+dy*dy;
          if(distSq<radiusSq){
            var reportKey=prefixKey+nearby[i].layer+'|'+layerId;
            if(DEBUG&&!duplicateReports[reportKey]&&duplicateReportCount<40){
              duplicateReports[reportKey]=true;duplicateReportCount++;
              console.warn('[Atlas Canvas] overlapping place label skipped '+JSON.stringify({name:rawText,firstLayer:nearby[i].layer,duplicateLayer:layerId,distancePx:Math.round(Math.sqrt(distSq)),screen:[Math.round(x),Math.round(y)]}));
            }
            return true;
          }
        }
      }
      (placeLabelPositions[prefixKey+gx+'|'+gy]||(placeLabelPositions[prefixKey+gx+'|'+gy]=[])).push({x:x,y:y,layer:layerId});
      return false;
    }

    var z=Math.min(14,Math.floor(zoom)+1),scale=Math.pow(2,zoom+1-z);
    var zoomKey=Math.round(zoom*4)/4;
    var cx=centerW.x/scale,cy=centerW.y/scale;
    var left=cx-halfW/scale,top=cy-halfH/scale,size=256*scale;
    var dpr=this.dpr||1;
    var useDirectVector=size*dpr>MAX_TILE_BITMAP_PX;
    if(DEBUG)console.log('[canvas] useDirectVector=',useDirectVector,'dpr=',dpr,'size=',size,'tilesW=',tileCount,'tilesH=',tileCount);
    if(!useDirectVector){
      ctx.setTransform(dpr,0,0,dpr,margin*dpr,margin*dpr);
      ctx.fillStyle=this._bgColor;
      ctx.fillRect(minVX,minVY,vw,vh);
    }
    var tiles=[],tileCount=Math.pow(2,z),staleRebuilds=0,needsRefinement=false;
    var xStart=Math.floor((left-margin/scale)/256),xEnd=Math.floor((left+(w+margin)/scale)/256);
    var yStart=Math.floor((top-margin/scale)/256),yEnd=Math.floor((top+(h+margin)/scale)/256);
    var tileKeys=useDirectVector?[]:null;
    var t0=performance.now(),pMissing=0;
    for(var tx=xStart;tx<=xEnd;tx++)
      for(var ty=yStart;ty<=yEnd;ty++){
        if(tx<0||ty<0||tx>=tileCount||ty>=tileCount)continue;
        var key='v'+z+'/'+tx+'/'+ty;
        var tile=this.tile(z,tx,ty);
        if(!tile){if(tile===null)pMissing++;continue;}
        if(useDirectVector){
          tileKeys.push(key);
          tiles.push({data:tile,symbols:this._getTileSymbols(key,tile,z,zoomKey),x:(tx*256-left)*scale,y:(ty*256-top)*scale});
        } else {
          var bm=this.tileBitmaps[key];
          var stale=!bm||bm.styleVersion!==this._styleVersion||bm.zoomKey!==zoomKey;
          if(!bm||bm.styleVersion!==this._styleVersion){
            if(DEBUG)console.log('[canvas] rebuilding tile bitmap for',key);
            bm=this._buildTileBitmap(key,tile,z,zoomKey,size,bm);
          } else if(stale){
            if(!this._pinching&&staleRebuilds<MAX_STALE_REBUILDS_PER_FRAME){
              if(DEBUG)console.log('[canvas] stale rebuild tile bitmap',key);
              bm=this._buildTileBitmap(key,tile,z,zoomKey,size,bm);
              staleRebuilds++;
            } else {
              needsRefinement=true;
            }
          } else {
            this._touchLRU(this.tileBitmapOrder,key);
          }
          bm.frame=this._frameId;
          tiles.push({bm:bm,symbols:bm.symbols,x:(tx*256-left)*scale,y:(ty*256-top)*scale});
        }
      }
    if(DEBUG)console.log('[canvas] tile count=',tiles.length,'staleRebuilds=',staleRebuilds,'needsRefinement=',needsRefinement);

    var pTiles=performance.now();

    // 1. Render map geometry at full native DPR:
    //    - zoom <= 14 (dpr=2) / <= 15 (dpr=1): full-res per-tile bitmap blits
    //    - higher street-level zooms: crisp vector pan buffer with edge-strip updates
    var ti,tEntry;
    if(useDirectVector){
      this._renderDirectPanBuffer(ctx,tiles,tileKeys.join(','),size,zoom,z,w,h,vw,vh,margin,dpr,centerW,hasBearing,br);
      if(hasBearing){ctx.save();ctx.translate(halfW,halfH);ctx.rotate(br);ctx.translate(-halfW,-halfH);}
    } else {
      this._panState.valid=false;
      if(hasBearing){ctx.save();ctx.translate(halfW,halfH);ctx.rotate(br);ctx.translate(-halfW,-halfH);}
      for(ti=0;ti<tiles.length;ti++){
        tEntry=tiles[ti];
        if(!hasBearing){
          var dx0=Math.floor(tEntry.x),dy0=Math.floor(tEntry.y);
          var dx1=Math.floor(tEntry.x+size),dy1=Math.floor(tEntry.y+size);
          ctx.drawImage(tEntry.bm.canvas,dx0,dy0,dx1-dx0,dy1-dy0);
        } else {
          ctx.drawImage(tEntry.bm.canvas,tEntry.x,tEntry.y,size,size);
        }
      }
    }
    var pGeom=performance.now();

    // 2. Draw cached tile symbols/labels via crisp DPR label sprites (no per-frame strokeText).
    var spriteReady=this.spriteImage&&this.spriteImage.complete&&this.spriteImage.naturalWidth;
    var spriteIndex=this.spriteIndex;
    var lastFont='',lastFill='';
    for(ti=0;ti<tiles.length;ti++){
      tEntry=tiles[ti];
      var syms=tEntry.symbols;
      if(!syms||!syms.length)continue;
      var txBase=tEntry.x,tyBase=tEntry.y;
      for(var si=0;si<syms.length;si++){
        var sym=syms[si];
        var sx=sym.normX*size,sy=sym.normY*size;
        var drawX=txBase+sx,drawY=tyBase+sy;
        var screenX,screenY;
        if(!hasBearing){screenX=drawX;screenY=drawY;}
        else{var mx=drawX-halfW,my=drawY-halfH;screenX=mx*bco-my*bsi+halfW;screenY=mx*bsi+my*bco+halfH;}
        if(screenX<minVX-120||screenY<minVY-60||screenX>maxVX+120||screenY>maxVY+60)continue;
        if(sym.text&&!sym.isLine){
          if(!sym.isOfflineLayer&&isNearOfflinePlace(screenX,screenY)){
            if(sym.traceTarget)traceNamedPlaceLabel(sym.traceTarget,sym.text,sym.layerId,screenX,screenY,'suppressed-by-offline-place-label',sym.props,sym.textField);
            continue;
          }
          var duplicate=isOverlappingPlaceLabel(sym.textLower,sym.text,screenX,screenY,sym.layerId,sym.labelPrefix,sym.labelRadiusSq,sym.labelReach);
          if(sym.traceTarget)traceNamedPlaceLabel(sym.traceTarget,sym.text,sym.layerId,screenX,screenY,duplicate?'suppressed':'drawn',sym.props,sym.textField);
          if(duplicate)continue;
        } else if(sym.text&&sym.traceTarget){
          traceNamedPlaceLabel(sym.traceTarget,sym.text,sym.layerId,screenX,screenY,'drawn',sym.props,sym.textField);
        }
        if(sym.icon&&spriteReady&&spriteIndex){
          var sprite=spriteIndex[sym.icon];
          if(sprite){
            var sratio=sprite.pixelRatio||1;
            var iw=sprite.width/sratio*sym.iconSize,ih=sprite.height/sratio*sym.iconSize;
            ctx.drawImage(this.spriteImage,sprite.x,sprite.y,sprite.width,sprite.height,drawX-iw/2,drawY-ih/2,iw,ih);
          }
        }
        if(sym.text){
          var lsp=this._getLabelSprite(sym.text,sym.textSize,sym.textColor,sym.haloColor,sym.haloWidth,dpr);
          ctx.drawImage(lsp.canvas,drawX-lsp.anchorX,drawY-lsp.anchorY,lsp.w,lsp.h);
        }
      }
    }
    if(hasBearing)ctx.restore();

    var pLabels=performance.now();

    // 3. Draw GeoJSON overlays (routes, arrows, dynamic markers/labels).
    var routeLineMs=0,routeArrowMs=0;
    var geoLayers=this._geoLayers;
    for(var gi=0;gi<geoLayers.length;gi++){
      var l=geoLayers[gi];
      var s=self.sources[l.source];
      if(!s||s.type!=='geojson'||!s.data||!self.layerVisible(l))continue;
      var features=s.data.type==='FeatureCollection'?s.data.features:[s.data];
      var p=l.paint||{},layout=l.layout||{};
      for(var fi=0;fi<features.length;fi++){
        var f=features[fi];
        if(!f.geometry||l.filter&&!expr(l.filter,f.properties||{},zoom,0))continue;
        var g=f.geometry,props=f.properties||{},color=expr(p['line-color']||p['circle-color']||p['text-color'],props,zoom,0)||'#2563eb';
        if(g.type==='LineString'&&l.type==='line'){
          var routeLineStart=performance.now();
          var routePath=cachedRoutePath(g.coordinates,worldN);
          var lineW=Number(p['line-width'])||4;
          var lineDash=!!p['line-dasharray'];
          var lineOpacity=p['line-opacity']===undefined?1:p['line-opacity'];
          if(routePath){
            // Map world-space route vertices to the visible Canvas buffer in a
            // single affine transform; the Path2D itself survives camera pans.
            ctx.save();
            ctx.setTransform(dpr*bco,dpr*bsi,-dpr*bsi,dpr*bco,
              dpr*(margin+halfW-centerW.x*bco+centerW.y*bsi),
              dpr*(margin+halfH-centerW.x*bsi-centerW.y*bco));
            ctx.strokeStyle=color;ctx.lineWidth=lineW;ctx.lineJoin='round';ctx.lineCap='round';
            if(lineDash)ctx.setLineDash([4,5]);
            if(lineOpacity!==1)ctx.globalAlpha=lineOpacity;
            ctx.stroke(routePath);
            ctx.restore();
          }else{
            // Compatibility fallback for WebViews without Path2D.
            ctx.beginPath();
            var wpts=worldPtsFor(g.coordinates,worldN);
            var prevLX=NaN,prevLY=NaN,lastIdx=wpts.length-1;
            for(var li=0;li<=lastIdx;li++){
              var wp=wpts[li],ddx=wp[0]-centerW.x,ddy=wp[1]-centerW.y,lx,ly;
              if(!hasBearing){lx=ddx+halfW;ly=ddy+halfH;}
              else{lx=ddx*bco-ddy*bsi+halfW;ly=ddx*bsi+ddy*bco+halfH;}
              if(!li){ctx.moveTo(lx,ly);prevLX=lx;prevLY=ly;}
              else if(li===lastIdx||Math.abs(lx-prevLX)+Math.abs(ly-prevLY)>=0.75){ctx.lineTo(lx,ly);prevLX=lx;prevLY=ly;}
            }
            ctx.strokeStyle=color;ctx.lineWidth=lineW;ctx.lineJoin='round';ctx.lineCap='round';
            if(lineDash)ctx.setLineDash([4,5]);
            if(lineOpacity!==1)ctx.globalAlpha=lineOpacity;
            ctx.stroke();
            if(lineDash)ctx.setLineDash([]);
            if(lineOpacity!==1)ctx.globalAlpha=1;
          }
          routeLineMs+=performance.now()-routeLineStart;
        }
        // Canvas fallback support for MapLibre's symbol-placement: line. Route
        // arrows follow the projected path and keep the direction of travel.
        if((g.type==='LineString'||g.type==='MultiLineString')&&l.type==='symbol'&&layout['symbol-placement']==='line'){
          var routeArrowStart=performance.now();
          var paths=g.type==='LineString'?[g.coordinates]:g.coordinates;
          var iconId=expr(layout['icon-image'],props,zoom,0), image=self.images[iconId], spriteL=spriteIndex&&spriteIndex[iconId];
          var textValue=expr(layout['text-field'],props,zoom,0), textSizeL=Number(expr(layout['text-size'],props,zoom,0))||16;
          var iconSizeL=Number(expr(layout['icon-size'],props,zoom,0))||1;
          var spacing=Number(expr(layout['symbol-spacing'],props,zoom,0))||180;
          for(var pi2=0;pi2<paths.length;pi2++){
            var coords=paths[pi2];
            if(!coords||coords.length<2)continue;
            var arrowAnchors=cachedRouteArrowAnchors(coords,worldN,spacing);
            for(var sci=0;sci<arrowAnchors.length;sci++){
              var arrow=arrowAnchors[sci];
              var dxw=arrow[0]-centerW.x,dyw=arrow[1]-centerW.y;
              var ax=dxw*bco-dyw*bsi+halfW,ay=dxw*bsi+dyw*bco+halfH;
              if(ax>=minVX-30&&ay>=minVY-30&&ax<=maxVX+30&&ay<=maxVY+30){
                ctx.save();ctx.translate(ax,ay);ctx.rotate(arrow[2]+br);
                if(spriteL&&spriteReady){
                  var sr=spriteL.pixelRatio||1,sw=spriteL.width/sr*iconSizeL,sh=spriteL.height/sr*iconSizeL;
                  ctx.drawImage(self.spriteImage,spriteL.x,spriteL.y,spriteL.width,spriteL.height,-sw/2,-sh/2,sw,sh);
                }else if(image&&image.data&&image.data.width&&image.data.height){
                  var pixels=image.data;
                  if(!image._atlasCanvas){var cv=document.createElement('canvas');cv.width=pixels.width;cv.height=pixels.height;cv.getContext('2d').putImageData(pixels,0,0);image._atlasCanvas=cv;}
                  var ir=image.pixelRatio||2,iw2=pixels.width/ir*iconSizeL,ih2=pixels.height/ir*iconSizeL;
                  ctx.drawImage(image._atlasCanvas,-iw2/2,-ih2/2,iw2,ih2);
                }else if(textValue){
                  var lf='bold '+textSizeL+'px sans-serif';
                  if(lastFont!==lf){ctx.font=lf;lastFont=lf;}
                  ctx.textAlign='center';ctx.textBaseline='middle';
                  var halo=Number(expr(p['text-halo-width'],props,zoom,0))||0;
                  if(halo){ctx.lineWidth=halo*2;ctx.strokeStyle=expr(p['text-halo-color'],props,zoom,0)||'#fff';ctx.strokeText(textValue,0,0);}
                  ctx.fillStyle=expr(p['text-color'],props,zoom,0)||color;ctx.fillText(textValue,0,0);
                }else{
                  var edge=props.color||color;
                  ctx.beginPath();ctx.moveTo(9,0);ctx.lineTo(-6,-6);ctx.lineTo(-3,0);ctx.lineTo(-6,6);ctx.closePath();
                  ctx.fillStyle='#fff';ctx.strokeStyle=edge;ctx.lineWidth=2.2;ctx.lineJoin='round';ctx.fill();ctx.stroke();
                }
                ctx.restore();
              }
            }
          }
          routeArrowMs+=performance.now()-routeArrowStart;
        }
        if(g.type==='Point'&&(l.type==='circle'||l.type==='symbol')){
          var q=projWorld(worldPtFor(g.coordinates,worldN));
          if(q.x<minVX-50||q.y<minVY-50||q.x>maxVX+50||q.y>maxVY+50)continue;
          if(q.x>=-50&&q.y>=-50&&q.x<=w+50&&q.y<=h+50)self.hits.push({layer:l.id,point:q,feature:f});
          if(l.type==='circle'){
            var radius=Number(p['circle-radius'])||5;ctx.beginPath();ctx.arc(q.x,q.y,radius,0,Math.PI*2);ctx.fillStyle=color;ctx.fill();
            if(p['circle-stroke-width']){ctx.strokeStyle=expr(p['circle-stroke-color'],props,zoom,0)||'#fff';ctx.lineWidth=p['circle-stroke-width'];ctx.stroke();}
          }else{
            var icon=expr(layout['icon-image'],props,zoom,0), imageP=self.images[icon], spriteP=spriteIndex&&spriteIndex[icon];
            if(spriteP&&spriteReady){
              var ratio=spriteP.pixelRatio||1,sz=Number(expr(layout['icon-size'],props,zoom,0))||1;
              var iwp=spriteP.width/ratio*sz,ihp=spriteP.height/ratio*sz;
              ctx.drawImage(self.spriteImage,spriteP.x,spriteP.y,spriteP.width,spriteP.height,q.x-iwp/2,q.y-ihp/2,iwp,ihp);
            }
            if(imageP){
              var pixelsP=imageP.data;
              if(pixelsP&&pixelsP.width&&pixelsP.height){
                if(!imageP._atlasCanvas){
                  var cvP=document.createElement('canvas');cvP.width=pixelsP.width;cvP.height=pixelsP.height;
                  cvP.getContext('2d').putImageData(pixelsP,0,0);imageP._atlasCanvas=cvP;
                }
                var ratioP=imageP.pixelRatio||2,iwp2=pixelsP.width/ratioP,ihp2=pixelsP.height/ratioP;
                ctx.drawImage(imageP._atlasCanvas,q.x-iwp2/2,q.y-ihp2/2,iwp2,ihp2);
              }
            }
            var label=expr(layout['text-field'],props,zoom,0);
            if(label){
              var labelStr=String(label),labelLower=labelStr.trim().toLocaleLowerCase();
              var duplicatePlaceLabel=l.id==='places-labels'&&(
                isOverlappingPlaceLabel(labelLower,labelStr,q.x,q.y,l.id)||isOverlappingOfflinePlaceLabel(q.x,q.y)
              );
              var traceT=getTraceTarget(labelLower);
              if(traceT)traceNamedPlaceLabel(traceT,labelStr,l.id,q.x,q.y,duplicatePlaceLabel?'suppressed':'drawn',props,layout['text-field']);
              if(!duplicatePlaceLabel){
                if(lastFont!=='11px sans-serif'){ctx.font='11px sans-serif';lastFont='11px sans-serif';}
                ctx.textAlign='start';
                if(lastFill!==color){ctx.fillStyle=color;lastFill=color;}
                ctx.fillText(labelStr,q.x+5,q.y-5);
              }
            }
          }
        }
      }
    }
    var pOverlays=performance.now();
    for(var mi=0;mi<this.markers.length;mi++)this.markers[mi].update(function(pt){return projWorld(worldPtFor(pt,worldN));});
    this._glide.valid=!needsRefinement&&!this._pinching;
    this._glide.zoom=zoom;this._glide.bearing=bearing;this._glide.styleVersion=this._styleVersion;
    this._glide.centerX=centerW.x;this._glide.centerY=centerW.y;this._glide.margin=margin;
    this._glide.dx=0;this._glide.dy=0;
    this._drawn={zoom:zoom,center:{lng:this.center.lng,lat:this.center.lat}};
    this._placeLabelDuplicateReportCount=duplicateReportCount;
    this._khalifaTraceCount=khalifaTraceCount;
    if(needsRefinement&&!this._pinching)this.render('sharpen-tiles');
    if(PERF){
      var pEnd=performance.now(),total=pEnd-pStart;
      var parts={
        setup:t0-pStart,
        bitmapBuild:this._pBuildMs,
        symbols:this._pSymMs,
        tileLookup:Math.max(0,pTiles-t0-this._pBuildMs-this._pSymMs),
        geometry:pGeom-pTiles,
        labels:pLabels-pGeom,
        routes:pOverlays-pLabels,
        routeLine:routeLineMs,
        routeArrows:routeArrowMs,
        routesOther:Math.max(0,(pOverlays-pLabels)-routeLineMs-routeArrowMs),
        markers:pEnd-pOverlays
      };
      var names=Object.keys(parts),top=names[0];
      names.forEach(function(k){perfStat(k,parts[k]);if(parts[k]>parts[top])top=k;});
      perfStat('drawTotal',total);
      if(total>SLOW_DRAW_MS){
        perfLog('SLOWDRAW total='+ms(total)+'ms WORST='+top+' why='+Object.keys(this._pWhy).join('+')+' mode='+this._pMode+' zoom='+zoom.toFixed(2)+
          ' tiles='+tiles.length+' missing='+pMissing+' built='+this._pBuilds+' markers='+this.markers.length+' | '+
          names.map(function(k){return k+'='+ms(parts[k]);}).join(' '));
      }
      this._pWhy={};
    }
  };
  CanvasMap.prototype.layerVisibleAt=function(l,z){
    var minzoom=l.minzoom||0;
    // Keep minor roads and paths quieter at overview zooms; reveal them as the
    // user zooms in, without changing the WebGL renderer's style thresholds.
    if(DETAIL_ROAD_MIN_ZOOM[l.id]!==undefined)minzoom=Math.max(minzoom,DETAIL_ROAD_MIN_ZOOM[l.id]);
    var isOfflinePlace=l.id==='places-labels';
    if(isOfflinePlace)minzoom=Math.min(minzoom,this.offlinePlacesMinZoom);
    if(z<minzoom||z>=(l.maxzoom===undefined?25:l.maxzoom)||l.layout&&l.layout.visibility==='none')return false;
    // Enforce the close-up label limit independently of the style on the 2D renderer.
    if(isOfflinePlace)return z>=this.offlinePlacesMinZoom;
    return !PLACE_LABEL_LAYERS[l.id]||z>=this.placeLabelMinZoom;
  };
  CanvasMap.prototype.layerVisible=function(l){return this.layerVisibleAt(l,this.zoom);};
  CanvasMap.prototype.queryRenderedFeatures=function(point,options){
    var layers=options&&options.layers;
    return this.hits.filter(function(h){
      var dx=h.point.x-point.x,dy=h.point.y-point.y;
      return (!layers||layers.indexOf(h.layer)>=0)&&(dx*dx+dy*dy)<196;
    }).map(function(h){return h.feature;});
  };
  CanvasMap.prototype.querySourceFeatures=function(){return [];};
  // Rotate the marker element by the map's current bearing so markers follow
  // the map rotation instead of lagging behind it.
  function markerTransform(m,x,y,ty){
    var bearing=m.map?m.map.getBearing():0;
    return 'translate3d('+x+'px,'+y+'px,0) rotate('+bearing+'deg) translate(-50%,'+ty+')';
  }
  function Marker(o){
    o=o||{};this.el=o.element||document.createElement('div');
    if(!o.element){this.el.style.cssText='width:20px;height:20px;border:2px solid white;border-radius:50%;background:'+(o.color||'#e33');}
    this.el.style.position='absolute';this.el.style.left='0px';this.el.style.top='0px';
    this.el.style.zIndex=3;this.el.style.willChange='transform';
    this.anchor=o.anchor||'center';this._lx=NaN;this._ly=NaN;this._la='';this._baseX=NaN;this._baseY=NaN;
  }
  Marker.prototype.setLngLat=function(p){this.pos=ll(p);this.update();return this;};
  Marker.prototype.getLngLat=function(){return this.pos;};
  Marker.prototype.addTo=function(m){this.map=m;m.markers.push(this);m.el.appendChild(this.el);this.update();return this;};
  Marker.prototype.update=function(projFn){
    if(!this.map||!this.pos)return;
    var p=projFn?projFn(this.pos):this.map.project(this.pos);
    var x=Math.round(p.x*10)/10,y=Math.round(p.y*10)/10;
    if(projFn){this._baseX=x;this._baseY=y;}
    if(this._lx===x&&this._ly===y&&this._la===this.anchor)return;
    this._lx=x;this._ly=y;this._la=this.anchor;
    var ty=this.anchor==='bottom'?'-100%':'-50%';
    this.el.style.transform=markerTransform(this,x,y,ty);
    if(this.popup&&this.popup.node)this.popup.node.style.transform='translate3d('+x+'px,'+y+'px,0) translate(-50%,-110%)';
  };
  Marker.prototype.shiftBy=function(dx,dy){
    if(!this.map||!this.pos||isNaN(this._baseX)||isNaN(this._baseY))return;
    var x=this._baseX+dx,y=this._baseY+dy;
    if(this._lx===x&&this._ly===y&&this._la===this.anchor)return;
    this._lx=x;this._ly=y;this._la=this.anchor;
    var ty=this.anchor==='bottom'?'-100%':'-50%';
    this.el.style.transform=markerTransform(this,x,y,ty);
    if(this.popup&&this.popup.node)this.popup.node.style.transform='translate3d('+x+'px,'+y+'px,0) translate(-50%,-110%)';
  };
  Marker.prototype.remove=function(){if(this.map)this.map.markers=this.map.markers.filter(function(m){return m.el!==this.el;},this);if(this.el.parentNode)this.el.parentNode.removeChild(this.el);this.map=null;return this;};
  Marker.prototype.setPopup=function(p){this.popup=p;var self=this;this.el.addEventListener('click',function(e){e.stopPropagation();self.togglePopup();});return this;};
  Marker.prototype.togglePopup=function(){if(!this.popup||!this.map)return this;if(this.popup.node){this.popup.node.remove();this.popup.node=null;}else this.popup.setLngLat(this.pos).addTo(this.map);return this;};
  function Popup(){ }
  Popup.prototype.setLngLat=function(p){this.pos=ll(p);return this;};
  Popup.prototype.setHTML=function(h){this.html=h;return this;};
  Popup.prototype.addTo=function(m){
    var p=m.project(this.pos);
    this.node=document.createElement('div');
    this.node.style.cssText='position:absolute;left:0px;top:0px;z-index:8;background:white;color:#222;padding:10px;border-radius:8px;will-change:transform;';
    this.node.style.transform='translate3d('+p.x+'px,'+p.y+'px,0) translate(-50%,-110%)';
    this.node.innerHTML=this.html||'';m.el.appendChild(this.node);return this;
  };
  window.atlasCanvasGL={Map:CanvasMap,Marker:Marker,Popup:Popup,LngLatBounds:Bounds,setRTLTextPlugin:function(){},addProtocol:function(){}};
}());