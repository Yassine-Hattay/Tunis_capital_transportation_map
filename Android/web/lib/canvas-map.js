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
  // Recent synchronous work spans (only while PERF) so long-task and LoAF
  // logs can attribute slow main-thread tasks to our own functions.
  var perfOps=[];
  function perfSpan(name,start,end){
    if(!PERF)return;
    perfOps.push({n:name,s:start,e:end});
    if(perfOps.length>64)perfOps.shift();
  }
  function perfOpsDuring(start,end){
    var out=[];
    for(var i=0;i<perfOps.length;i++){
      var o=perfOps[i],a=Math.max(o.s,start),b=Math.min(o.e,end);
      if(b-a>=1)out.push(o.n+':'+ms(b-a));
    }
    return out.length?out.join(','):'none';
  }
  if(PERF&&typeof PerformanceObserver!=='undefined'){
    try{new PerformanceObserver(function(list){list.getEntries().forEach(function(e){perfStat('longtask',e.duration);});}).observe({entryTypes:['longtask']});}catch(e){}
  }
  var DEG_TO_RAD = Math.PI / 180;
  var RAD_TO_DEG = 180 / Math.PI;
  var MAX_DECODED_TILES = 160;
  var MAX_TILE_BITMAPS = 40;
  var MAX_TILE_BITMAP_PX = 1024; // Use the reusable vector pan buffer at street zooms; large bitmaps are slow to build.
  // Canvas sharpness, picked in Customize UI > Developer Tools (default 2x).
  function readCanvasResolution(){
    try {
      var v=Number(localStorage.getItem('atlas_canvas_resolution'));
      if(v===1||v===1.5||v===2||v===3)return v;
    } catch(e) {}
    return 2;
  }
  var MAX_TILES_IN_FLIGHT = 4;
  var TILE_SLICE_MS = 7; // longest stretch of tile drawing before yielding to touches
  var TILE_PRESENT_MS = 300; // show finished tiles at most this often
  var TILE_REDRAW_BATCH_MS = 120; // group tiles that arrive close together
  var SHARPEN_AFTER_TOUCH_MS = 300; // don't re-sharpen tiles between two quick gestures
  var MAX_TILE_BITMAP_PIXELS = 10 * 1024 * 1024;
  var MAX_LABEL_SPRITES = 600; // must exceed the labels on screen, or the cache thrashes
  var MAX_ICON_SPRITES = 400;
  var MAX_STALE_REBUILDS_PER_FRAME = 2;
  var POINT_INDEX_MIN_FEATURES = 256;
  var POINT_INDEX_CELL = 1/262144; // normalized world cell (~256 CSS px at zoom 17)
  // Fling inertia (px / ms units), tuned to feel like MapLibre's drag pan.
  var INERTIA_MIN_SPEED = 0.12;
  var INERTIA_MAX_SPEED = 1.4;
  var INERTIA_DECELERATION = 0.00075;
  var INERTIA_MAX_DURATION = 1500;
  var INERTIA_SAMPLE_WINDOW = 120;
  // 3D tilt (pitch) for the 2D renderer. The flat map is drawn into a larger
  // buffer, then warped with a ground-plane perspective (see _paintTilt).
  var TILT_MAX_PITCH = 40; // degrees; same limit as the WebGL map
  var TILT_FLAT_W = 1.9; // flat buffer width / screen width
  var TILT_FLAT_H = 1.95; // flat buffer height / screen height
  var DETAIL_ROAD_MIN_ZOOM = {'streets-tertiary':12,'streets-residential':14,'streets-unclassified':15,'streets-pedestrian':16};
  var PLACE_LABEL_LAYERS = {'place-labels':1,'pois':1,'public-transport':1,'sites-generic-label':1,'street-labels':1};

  function ll(p) { return Array.isArray(p) ? {lng:p[0],lat:p[1]} : p; }
  // Normalized [0..1] Mercator position depends only on lng/lat, not on the
  // current zoom. Cache it per coordinate array/object in a WeakMap so zooming
  // (pinch, inertia, route reprojection) multiplies instead of re-running trig
  // without adding enumerable properties to user-visible LngLat objects.
  var normalizedCache=typeof WeakMap!=='undefined'?new WeakMap():null;
  function normalizedPointFor(p) {
    if(normalizedCache&&p&&typeof p==='object'){
      var cached=normalizedCache.get(p);
      if(cached)return cached;
    }else if(p&&p._wn)return p._wn;
    var q=ll(p),lat=Math.max(-MAX_LAT,Math.min(MAX_LAT,q.lat))*DEG_TO_RAD;
    var w={x:(q.lng+180)/360,y:(1-Math.log(Math.tan(lat)+1/Math.cos(lat))/Math.PI)/2};
    if(normalizedCache&&p&&typeof p==='object')normalizedCache.set(p,w);
    else try{if(p)p._wn=w;}catch(e){}
    return w;
  }
  function worldWithN(p,n) {
    var w=normalizedPointFor(p);
    return {x:w.x*n,y:w.y*n};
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
    if(cached&&cached.n===n)return cached;
    var pts=worldPtsFor(coords,n),path=new Path2D(),ox=0,oy=0;
    if(pts.length){
      // Store the path relative to its first vertex. Raw world coordinates
      // grow to 10^8 px at close zooms, and 32-bit canvas path precision then
      // rounds vertices, so the line jumps and cuts across streets.
      ox=pts[0][0];oy=pts[0][1];
      path.moveTo(0,0);
      var lastX=ox,lastY=oy,lastIndex=pts.length-1;
      for(var i=1;i<pts.length;i++){
        var px=pts[i][0],py=pts[i][1];
        if(i===lastIndex||Math.abs(px-lastX)+Math.abs(py-lastY)>=0.75){
          path.lineTo(px-ox,py-oy);lastX=px;lastY=py;
        }
      }
    }
    cached={n:n,path:path,ox:ox,oy:oy};
    try{coords._atlasRoutePath=cached;}catch(e){}
    return cached;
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
  // Decode a protobuf Value message directly from a byte slice.
  function decodeValue(b, p, end) {
    var out = null, c, mm, val;
    while (p < end) {
      var t = 0; mm = 1;
      do { c = b[p++]; t += (c & 127) * mm; mm *= 128; } while (c & 128);
      var f = t >> 3, w = t & 7;
      if (f === 1 && w === 2) {
        var n = 0; mm = 1;
        do { c = b[p++]; n += (c & 127) * mm; mm *= 128; } while (c & 128);
        out = decoder.decode(b.subarray(p, p + n)); p += n;
      } else if ((f === 2 && w === 5) || (f === 3 && w === 1)) {
        var size = w === 5 ? 4 : 8;
        var v = new DataView(b.buffer, b.byteOffset + p, size);
        out = size === 4 ? v.getFloat32(0, true) : v.getFloat64(0, true); p += size;
      } else if (w === 0) {
        val = 0; mm = 1;
        do { c = b[p++]; val += (c & 127) * mm; mm *= 128; } while (c & 128);
        if (f === 7) out = !!val; else if (f === 6) out = val % 2 ? -(val + 1) / 2 : val / 2; else out = val;
      } else if (w === 1) p += 8;
      else if (w === 5) p += 4;
      else if (w === 2) {
        var sn = 0; mm = 1;
        do { c = b[p++]; sn += (c & 127) * mm; mm *= 128; } while (c & 128);
        p += sn;
      } else throw Error('Invalid tile field');
    }
    return out;
  }
  // Allocation-light MVT decoder: parses varints in place instead of building
  // packed tag/geometry arrays and a Reader object for every feature.
  function decodeTile(buf) {
    var b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    var bl = b.length, p = 0, c, t, f, w, n, mm;
    var layers = {};
    while (p < bl) {
      t = 0; mm = 1;
      do { if (p >= bl) throw Error('Truncated tile'); c = b[p++]; t += (c & 127) * mm; mm *= 128; } while (c & 128);
      f = t >> 3; w = t & 7;
      if (f !== 3 || w !== 2) {
        if (w === 0) { do { if (p >= bl) throw Error('Truncated tile'); c = b[p++]; } while (c & 128); }
        else if (w === 1) p += 8;
        else if (w === 2) { n = 0; mm = 1; do { c = b[p++]; n += (c & 127) * mm; mm *= 128; } while (c & 128); p += n; }
        else if (w === 5) p += 4;
        else throw Error('Invalid tile field');
        continue;
      }
      n = 0; mm = 1;
      do { if (p >= bl) throw Error('Truncated tile'); c = b[p++]; n += (c & 127) * mm; mm *= 128; } while (c & 128);
      var lb = b.subarray(p, p + n), ll = lb.length, lp = 0;
      p += n;
      function lv() {
        var v = 0, m = 1, cc;
        do { if (lp >= ll) throw Error('Truncated tile'); cc = lb[lp++]; v += (cc & 127) * m; m *= 128; } while (cc & 128);
        return v;
      }
      var name = '', extent = 4096, keys = [], vals = [], raw = [];
      while (lp < ll) {
        var lf = lv(), lw = lf & 7, ln = lf >> 3;
        if (ln === 1 && lw === 2) { var nl = lv(); name = decoder.decode(lb.subarray(lp, lp + nl)); lp += nl; }
        else if (ln === 2 && lw === 2) { var fl = lv(); raw.push(lb.subarray(lp, lp + fl)); lp += fl; }
        else if (ln === 3 && lw === 2) { var kl = lv(); keys.push(decoder.decode(lb.subarray(lp, lp + kl))); lp += kl; }
        else if (ln === 4 && lw === 2) { var vl = lv(); vals.push(decodeValue(lb, lp, lp + vl)); lp += vl; }
        else if (ln === 5 && lw === 0) extent = lv();
        else if (lw === 0) lv();
        else if (lw === 1) lp += 8;
        else if (lw === 2) { var sl = lv(); lp += sl; }
        else if (lw === 5) lp += 4;
        else throw Error('Invalid tile field');
      }
      var features = [];
      for (var rfi = 0; rfi < raw.length; rfi++) {
        var fb = raw[rfi], fp = 0, fbl = fb.length;
        var props = {}, type = 0, paths = [];
        while (fp < fbl) {
          var ft = 0; mm = 1;
          do { if (fp >= fbl) throw Error('Truncated tile'); c = fb[fp++]; ft += (c & 127) * mm; mm *= 128; } while (c & 128);
          var ff = ft >> 3, fw = ft & 7;
          if (ff === 2 && fw === 2) {
            var tn = 0; mm = 1;
            do { c = fb[fp++]; tn += (c & 127) * mm; mm *= 128; } while (c & 128);
            var te = fp + tn;
            while (fp < te) {
              var ki = 0; mm = 1;
              do { c = fb[fp++]; ki += (c & 127) * mm; mm *= 128; } while (c & 128);
              var vi = 0; mm = 1;
              do { c = fb[fp++]; vi += (c & 127) * mm; mm *= 128; } while (c & 128);
              props[keys[ki]] = vals[vi];
            }
          } else if (ff === 3 && fw === 0) {
            type = 0; mm = 1;
            do { c = fb[fp++]; type += (c & 127) * mm; mm *= 128; } while (c & 128);
          } else if (ff === 4 && fw === 2) {
            var gn = 0; mm = 1;
            do { c = fb[fp++]; gn += (c & 127) * mm; mm *= 128; } while (c & 128);
            var ge = fp + gn, path = null, x = 0, y = 0;
            while (fp < ge) {
              var cmd = 0; mm = 1;
              do { c = fb[fp++]; cmd += (c & 127) * mm; mm *= 128; } while (c & 128);
              var op = cmd & 7, count = cmd >> 3;
              if (op === 7) { if (path && path.length) path.push(path[0]); continue; }
              if (op !== 1 && op !== 2) break;
              while (count-- && fp < ge) {
                var dx = 0; mm = 1;
                do { c = fb[fp++]; dx += (c & 127) * mm; mm *= 128; } while (c & 128);
                var dy = 0; mm = 1;
                do { c = fb[fp++]; dy += (c & 127) * mm; mm *= 128; } while (c & 128);
                x += dx % 2 ? -(dx + 1) / 2 : dx / 2; y += dy % 2 ? -(dy + 1) / 2 : dy / 2;
                if (op === 1 || !path) { path = []; paths.push(path); }
                path.push([x, y]);
              }
            }
          } else if (fw === 0) { do { c = fb[fp++]; } while (c & 128); }
          else if (fw === 1) fp += 8;
          else if (fw === 2) { var sn2 = 0; mm = 1; do { c = fb[fp++]; sn2 += (c & 127) * mm; mm *= 128; } while (c & 128); fp += sn2; }
          else if (fw === 5) fp += 4;
          else throw Error('Invalid tile field');
        }
        features.push({ type: type, properties: props, paths: paths, extent: extent });
      }
      layers[name] = features;
    }
    return layers;
  }

  // Decode vector tiles away from the UI thread when Blob workers are allowed.
  // The original synchronous decoder remains the compatibility fallback.
  var tileDecoderWorker=null, tileDecoderWorkerFailed=false, gunzipLogged=false;
  var tileDecodeJobs=Object.create(null), tileDecodeSequence=0;
  // Tiles that arrived while the user is dragging/flinging. Decoding on the
  // main thread takes 20-90ms per tile, so hold them until the gesture ends
  // and then decode one tile per task.
  var deferredDecodes=[], deferredFlushTimer=0;
  function finishDecodeJob(id,data,job){
    delete tileDecodeJobs[id];
    var cbStart=performance.now();
    try{
      var layers=decodeTile(data.decompressed);
      var decodeMs=performance.now()-cbStart;
      if(data.gunzipMs){
        perfStat('gunzipWorker',data.gunzipMs);
        if(!gunzipLogged){gunzipLogged=true;perfLog('DECOMP mode=worker ms='+ms(data.gunzipMs));}
      }
      job.callback(layers, decodeMs, true, null);
    }catch(error){
      job.callback(null, 0, true, error);
    }
  }
  function runDeferredDecodes(){
    deferredFlushTimer=0;
    if(!deferredDecodes.length)return;
    for(var i=0;i<deferredDecodes.length;i++){
      var m=deferredDecodes[i].job.map;
      if(m&&(m._interacting||m._inertia||m._pinching)){
        deferredFlushTimer=setTimeout(runDeferredDecodes,80);
        return;
      }
    }
    var item=deferredDecodes.shift();
    finishDecodeJob(item.id,item.data,item.job);
    if(deferredDecodes.length)deferredFlushTimer=setTimeout(runDeferredDecodes,0);
  }
  // Fallback when no Blob worker exists: decompress (if needed) and decode on
  // the main thread.
  function decodeTileFallback(buffer,compression,callback){
    var started=performance.now(),spanStart=started;
    function done(decoded,error){
      if(error){try{callback(null,performance.now()-started,false,error);}catch(e){callback(null,performance.now()-started,false,e);}}
      else{try{callback(decoded,performance.now()-started,false,null);}catch(e){callback(null,performance.now()-started,false,e);}}
    }
    function finish(){
      perfSpan('decodeMain',spanStart,performance.now());
    }
    if(compression===2){
      if(typeof DecompressionStream==='undefined'){
        done(null,new Error('cannot decompress: DecompressionStream unavailable'));
        finish();return;
      }
      var p=new Promise(function(resolve,reject){
        var stream=new Response(buffer).body;
        if(!stream){reject(new Error('no body'));return;}
        var gz=stream.pipeThrough(new DecompressionStream('gzip'));
        new Response(gz).arrayBuffer().then(function(dec){resolve(dec);},reject);
      });
      p.then(function(dec){
        try{done(decodeTile(dec));}catch(error){done(null,error);}
      },function(err){done(null,err);});
      finish();return;
    }
    try{done(decodeTile(buffer));}catch(error){done(null,error);}
    finish();
  }
  function getTileDecoderWorker(){
    if(tileDecoderWorker||tileDecoderWorkerFailed)return tileDecoderWorker;
    if(typeof Worker==='undefined'||typeof Blob==='undefined'||typeof URL==='undefined'||!URL.createObjectURL){
      tileDecoderWorkerFailed=true;perfLog('DECODER mode=main reason=workers-unsupported');return null;
    }
    try{
      // The worker decompresses gzip tiles (compression===2) itself so the
      // main thread never pays the ~450 ms per-tile DecompressionStream cost.
      var workerSource=[
      "var decoder=new TextDecoder('utf-8'); ",
      'var Reader='+Reader.toString()+';',
      'Reader.prototype.v='+Reader.prototype.v.toString()+';',
      'Reader.prototype.bytes='+Reader.prototype.bytes.toString()+';',
      'Reader.prototype.skip='+Reader.prototype.skip.toString()+';',
      'var packed='+packed.toString()+';',
      'var value='+value.toString()+';',
      'var decodeTile='+decodeTile.toString()+';',
      "self.onmessage="+function(e){
        var data=e.data,started=performance.now(),gunzipMs=0;
        function fail(error){self.postMessage({id:data.id,error:String(error &&error.message||error)});}
        function finish(decompressedBuf){
          // Transfer the decompressed buffer back to the main thread.
          // This avoids the massive structured-cloning penalty of posting JS objects.
          self.postMessage({id:data.id,decompressed:decompressedBuf,gunzipMs:gunzipMs}, [decompressedBuf]);
        }
        if(data.compression!==2){
          finish(data.buffer);
          return;
        }
        if(typeof DecompressionStream==='undefined'){
          self.postMessage({id:data.id,needsMainDecompress:true});
          return;
        }
        try{
          var stream=new Response(data.buffer).body.pipeThrough(new DecompressionStream('gzip'));
          new Response(stream).arrayBuffer().then(function(dec){
            gunzipMs=performance.now()-started;
            finish(dec);
          },fail);
        }catch(error){fail(error);}
      }.toString()+';'
    ].join('\n');

      var blobUrl=URL.createObjectURL(new Blob([workerSource],{type:'application/javascript'}));
      var worker=new Worker(blobUrl);
      worker._atlasBlobUrl=blobUrl;

      worker.onmessage=function(event){
      var data=event.data||{},job=tileDecodeJobs[data.id];
      if(!job)return;
      if(data.needsMainDecompress){
        var p=new Promise(function(resolve,reject){
          var stream=new Response(job.buffer).body;
          if(!stream){reject(new Error('no body'));return;}
          var gz=stream.pipeThrough(new DecompressionStream('gzip'));
          new Response(gz).arrayBuffer().then(function(dec){resolve(dec);},reject);
        });
        p.then(function(dec){
          try{worker.postMessage({id:data.id,buffer:dec,compression:1});}catch(err){delete tileDecodeJobs[data.id];job.callback(null,0,false,new Error('repost failed'));}
        },function(err){
          delete tileDecodeJobs[data.id];
          job.callback(null,0,false,new Error('mainDecompress error: '+String(err)));
        });
        return;
      }
      if(data.decompressed){
        // Hold main-thread decode until the gesture is over.
        var jobMap=job.map;
        if(jobMap&&(jobMap._interacting||jobMap._inertia||jobMap._pinching)){
          deferredDecodes.push({id:data.id,data:data,job:job});
          if(!deferredFlushTimer)deferredFlushTimer=setTimeout(runDeferredDecodes,80);
        } else {
          finishDecodeJob(data.id,data,job);
        }
      } else if(data.error) {
        delete tileDecodeJobs[data.id];
        job.callback(null, Number(data.decodeMs)||0, true, new Error(data.error));
      }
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
          decodeTileFallback(job.buffer,job.compression,job.callback);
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
  function decodeTileAsync(buffer,compression,callback,map){
  var worker=getTileDecoderWorker();
  if(!worker){decodeTileFallback(buffer,compression,callback);return;}
  var id=++tileDecodeSequence;
  // Do NOT store the buffer in the job. We will transfer it to the worker
  // to avoid a massive main-thread structured-cloning penalty (up to 150ms 
  // on Android 8 for 100KB+ buffers).
  tileDecodeJobs[id]={compression:compression,callback:callback,map:map||null};
  try{
  // Transfer ownership of the ArrayBuffer to the worker (0ms copy cost)
  worker.postMessage({id:id,buffer:buffer,compression:compression}, [buffer]);
  }catch(error){
  var job=tileDecodeJobs[id];delete tileDecodeJobs[id];
  // If transfer throws, the buffer was NOT detached, so fallback is still safe
  decodeTileFallback(buffer,compression,job.callback);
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
  // Cache every vector path in a fixed 256-unit tile space instead of in
  // rendered screen pixels. The draw transform scales that path to the current
  // zoom, so zooming and rebuilding bitmaps never invalidate the Path2D cache.
  function cachedMvtPath(f,close) {
    if(typeof Path2D==='undefined')return null;
    var key=close?'p':'l',cache=f._atlasPathCache||(f._atlasPathCache={});
    if(cache[key])return cache[key];
    var path=new Path2D();
    var invExt=256/f.extent;
    for(var pi=0;pi<f.paths.length;pi++){
      var points=f.paths[pi];
      for(var i=0;i<points.length;i++){
        var pt=points[i],x=pt[0]*invExt,y=pt[1]*invExt;
        if(i)path.lineTo(x,y);else path.moveTo(x,y);
      }
      if(close)path.closePath();
    }
    cache[key]=path;
    return path;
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
  // Large GeoJSON sources (places-labels: ~30k points, custom-place-sprites:
  // ~26k points, stops-csv: ~8k points) used to be scanned feature-by-feature
  // on every frame. Index their points once in normalized-world cells and scan
  // only the cells overlapping the viewport. The build is sliced in the
  // background so the first high-zoom draw does not pay the whole setup cost.
  function featureArrayOf(data) {
    if(!data)return null;
    if(data.type==='FeatureCollection')return data.features||null;
    return [data];
  }
  function createGeoPointIndex(data,features) {
    return {data:data,features:features,points:[],nonPoints:[],cells:Object.create(null),built:0,complete:false};
  }
  function stepGeoPointIndex(idx,deadline) {
    var features=idx.features,cell=POINT_INDEX_CELL,grid=Math.round(1/cell),cells=idx.cells;
    var i=idx.built,n=features.length;
    for(;i<n;i++){
      var f=features[i];
      var entry={f:f,i:i,pt:false};
      var g=f&&f.geometry;
      if(g&&g.type==='Point'&&g.coordinates&&g.coordinates.length>=2){
        var wn=normalizedPointFor(g.coordinates);
        var x=wn.x,y=wn.y;
        entry.pt=true;entry.x=x;entry.y=y;
        var cx=Math.floor(x/cell),cy=Math.floor(y/cell);
        if(cx<0)cx=0;else if(cx>=grid)cx=grid-1;
        if(cy<0)cy=0;else if(cy>=grid)cy=grid-1;
        var key=cx*grid+cy;
        (cells[key]||(cells[key]=[])).push(entry);
        idx.points.push(entry);
      } else {
        idx.nonPoints.push(entry);
      }
      if(deadline!==Infinity&&(i&255)===255&&performance.now()>deadline){i++;break;}
    }
    idx.built=i;
    if(i>=n){idx.complete=true;return true;}
    return false;
  }
  function onGeoIndexComplete(src,idx) {
    perfLog('GEOINDEX built id='+(src._atlasId||'?')+' features='+idx.features.length+' points='+idx.points.length);
    var owner=src._atlasOwner;
    // Only duplicate suppression for places-labels depends on completeness for
    // visual correctness. Redraw once if that index finishes after a high-zoom
    // frame already fell back to the linear scan.
    if(owner&&src._atlasId==='places-labels'&&owner.sources[src._atlasId]===src&&owner._drawn&&
       owner.zoom>=owner.placeLabelMinZoom&&!owner._interacting&&!owner._inertia&&!owner._pinching&&!owner._wheelTimer){
      owner.render('geo-index-ready');
    }
  }
  function scheduleGeoPointIndex(src,delay) {
    var idx=src._atlasPointIndex;
    if(!idx||idx.complete||src._atlasIndexTimer)return;
    src._atlasIndexTimer=setTimeout(function(){
      src._atlasIndexTimer=0;
      if(src._atlasPointIndex!==idx||idx.complete)return;
      var geoStart=performance.now();
      if(stepGeoPointIndex(idx,5))onGeoIndexComplete(src,idx);
      else scheduleGeoPointIndex(src,16);
      perfSpan('geoSlice',geoStart,performance.now());
    },delay||0);
  }
  function resetGeoPointIndex(src) {
    if(!src)return;
    if(src._atlasIndexTimer){clearTimeout(src._atlasIndexTimer);src._atlasIndexTimer=0;}
    src._atlasPointIndex=null;
  }
  // Returns null for small sources (they stay on the original linear scan).
  // Large sources build their index in 5ms background slices; draw() uses the
  // index only once complete, falling back to the linear scan in the meantime.
  function ensureGeoPointIndex(src) {
    if(!src)return null;
    var data=src.data,features=featureArrayOf(data);
    if(!features||features.length<POINT_INDEX_MIN_FEATURES)return null;
    var idx=src._atlasPointIndex;
    if(!idx||idx.data!==data){
      if(src._atlasIndexTimer){clearTimeout(src._atlasIndexTimer);src._atlasIndexTimer=0;}
      idx=src._atlasPointIndex=createGeoPointIndex(data,features);
      scheduleGeoPointIndex(src,0);
    } else if(!idx.complete&&!src._atlasIndexTimer){
      scheduleGeoPointIndex(src,16);
    }
    return idx;
  }
  function geoEntryCompare(a,b){return a.i-b.i;}
  function queryGeoPointIndex(idx,nx0,ny0,nx1,ny1) {
    var cell=POINT_INDEX_CELL,grid=Math.round(1/cell),cells=idx.cells,points=idx.points;
    var out=[];
    if(points.length){
      var cx0=Math.floor(nx0/cell),cy0=Math.floor(ny0/cell),cx1=Math.floor(nx1/cell),cy1=Math.floor(ny1/cell);
      if(cx0<0)cx0=0;if(cy0<0)cy0=0;if(cx1>=grid)cx1=grid-1;if(cy1>=grid)cy1=grid-1;
      var span=(cx1>=cx0&&cy1>=cy0)?(cx1-cx0+1)*(cy1-cy0+1):0;
      if(span>0&&span<=2048&&span*4<=points.length+256){
        for(var cx=cx0;cx<=cx1;cx++)for(var cy=cy0;cy<=cy1;cy++){
          var arr=cells[cx*grid+cy];
          if(!arr)continue;
          for(var k=0;k<arr.length;k++){
            var e=arr[k];
            if(e.x>=nx0&&e.x<=nx1&&e.y>=ny0&&e.y<=ny1)out.push(e);
          }
        }
      } else {
        for(var pi=0;pi<points.length;pi++){
          var pe=points[pi];
          if(pe.x>=nx0&&pe.x<=nx1&&pe.y>=ny0&&pe.y<=ny1)out.push(pe);
        }
      }
      if(out.length>1)out.sort(geoEntryCompare);
    }
    var non=idx.nonPoints;
    if(!non.length)return out;
    if(!points.length||!out.length)return non;
    // Keep original FeatureCollection order when a source mixes points and lines/polygons.
    var merged=[],a=0,b=0;
    while(a<out.length&&b<non.length){
      if(out[a].i<non[b].i)merged.push(out[a++]);else merged.push(non[b++]);
    }
    while(a<out.length)merged.push(out[a++]);
    while(b<non.length)merged.push(non[b++]);
    return merged;
  }
  function geoIndexNear(idx,qx,qy,r) {
    var points=idx&&idx.points;
    if(!points||!points.length)return false;
    var cell=POINT_INDEX_CELL,grid=Math.round(1/cell),cells=idx.cells,r2=r*r;
    var cx0=Math.floor((qx-r)/cell),cy0=Math.floor((qy-r)/cell),cx1=Math.floor((qx+r)/cell),cy1=Math.floor((qy+r)/cell);
    if(cx0<0)cx0=0;if(cy0<0)cy0=0;if(cx1>=grid)cx1=grid-1;if(cy1>=grid)cy1=grid-1;
    if(cx1-cx0>64||cy1-cy0>64){
      for(var i=0;i<points.length;i++){
        var p=points[i],dx=p.x-qx,dy=p.y-qy;
        if(dx*dx+dy*dy<r2)return true;
      }
      return false;
    }
    for(var cx=cx0;cx<=cx1;cx++)for(var cy=cy0;cy<=cy1;cy++){
      var arr=cells[cx*grid+cy];
      if(!arr)continue;
      for(var k=0;k<arr.length;k++){
        var e=arr[k],ex=e.x-qx,ey=e.y-qy;
        if(ex*ex+ey*ey<r2)return true;
      }
    }
    return false;
  }
  function getTraceTarget(textLower) {
    if(textLower.indexOf('khalifa')>=0||textLower.indexOf('\u062e\u0644\u064a\u0641\u0629')>=0)return 'Khalifa';
    if(textLower.indexOf('george')>=0||textLower.indexOf('\u062c\u0648\u0631\u062c')>=0)return 'George';
    return '';
  }
  function CanvasMap(opts) {
    var self=this;
    this.el=typeof opts.container==='string'?document.getElementById(opts.container):opts.container;
    this.center=ll(opts.center); this.zoom=opts.zoom||13;this.bearing=0;this.pitch=0;
    this._tiltCanvas=null; this._tiltCtx=null;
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
    this._pinchView=null; this._pinchApplyFrame=0;
    this._inertia=null; this._inertiaFrame=0;
    this._glideApplyFrame=0; this._glidePending=null;
    this.hits=[]; this.ready=false;
    this._pWhy={}; this._pBuilds=0; this._pBuildMs=0; this._pSymMs=0; this._pMode=''; this._pGlides=0; this._pDraws=0; this._watching=false; this._watchUntil=0;
    this._queue=[]; this._job=null; this._pumpTimer=0; this._unshown=0; this._shownAt=0; this._touchEnded=-1e9; this._holdTimer=0; this._benched=false;
    this._frameId=0; this._drawn=null; this._wheelTimer=0;
    this._tileReq=0; this._tileDone=0; this._tileStale=0; this._viewKeys=null; this._pMaxDecodeQ=0; this._fetchQueue=[]; this._inFlight=0;
    this._envLogged=false; this._benchRunning=false; this._rangeBenched=false; this._rangeBenchActive=false;
    this._styleVersion=1; this._clamped=false; this._interacting=false; this._pinching=false;
    this.el.innerHTML=''; this.el.style.touchAction='none'; this.el.style.overflow='hidden';
    // One painted canvas doubles as the input surface. Keeping a second
    // full-screen transparent canvas stacked above it doubled the compositor
    // work on the software WebView.
    this._view=document.createElement('canvas');
    this._view.style.cssText='position:absolute;left:0;top:0;touch-action:none;z-index:0;will-change:transform;';
    this.el.appendChild(this._view);
    try { this._vctx=this._view.getContext('2d',{alpha:false})||this._view.getContext('2d'); }
    catch(e) { this._vctx=this._view.getContext('2d'); }
    // The canvas buffer is padded off screen for cheap panning, but external
    // code expects getCanvas().clientWidth/Height to be the visible viewport.
    try {
      Object.defineProperty(this._view,'clientWidth',{configurable:true,get:function(){return self.w||0;}});
      Object.defineProperty(this._view,'clientHeight',{configurable:true,get:function(){return self.h||0;}});
    } catch(e) {}
    this.canvas=this._view;
    this.ctx=this._vctx;
    this.setStyle(opts.style);
    this.archive=new pmtiles.PMTiles(new URL('./data/pmtiles/tunis.pmtiles',location.href).href);
    this._instrumentArchive();
    this._observePerf();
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
    if(PERF)setTimeout(function(){self._rangeBench();},5000);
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
  CanvasMap.prototype.setStyle=function(style) {
    var self=this,oldSources=this.sources;
    Object.keys(oldSources).forEach(function(k){resetGeoPointIndex(oldSources[k]);if(oldSources[k])oldSources[k]._atlasOwner=null;});
    this.layers=[];this.sources={};
    (style.layers||[]).forEach(function(l){self.layers.push(l);});
    Object.keys(style.sources||{}).forEach(function(k){self.addSource(k,style.sources[k]);});
    this._invalidateStyle();
  };
  CanvasMap.prototype.isStyleLoaded=function(){return this.ready;};
  CanvasMap.prototype.addSource=function(id,src){
    var self=this,obj=Object.assign({},src);
    obj._atlasId=id;obj._atlasOwner=this;
    ensureGeoPointIndex(obj);
    obj.setData=function(d){
      obj.data=d;
      resetGeoPointIndex(obj);
      ensureGeoPointIndex(obj);
      self._glide.valid=false;
      self.render();
      return obj;
    };
    this.sources[id]=obj;
    return obj;
  };
  CanvasMap.prototype.getSource=function(id){return this.sources[id];};
  CanvasMap.prototype.removeSource=function(id){
    var s=this.sources[id];
    resetGeoPointIndex(s);
    if(s){s._atlasOwner=null;}
    delete this.sources[id];
    return this;
  };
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
      var wx=ox*cb-oy*sb,wy=ox*sb+oy*cb;
      var rawX=start.x-wx,rawY=start.y-wy;
      var clamped=self._clampWorldCenter({x:rawX,y:rawY},zoom,bearing);
      var targetX=clamped.x,targetY=clamped.y;
      // Stop the fling when it reaches the map edge on both axes.
      var pinnedX=vx===0||targetX!==rawX;
      var pinnedY=vy===0||targetY!==rawY;
      if(pinnedX&&pinnedY)done=true;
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
  CanvasMap.prototype.getPitch=function(){return this.pitch;};
  // Ground-plane tilt: flat offset (u,v) from the map center -> screen offset.
  CanvasMap.prototype._tiltParams=function(viewH){
    var p=this.pitch;
    if(!(p>0.05))return null;
    if(p>TILT_MAX_PITCH)p=TILT_MAX_PITCH;
    var h=viewH||this.h||0;
    if(!h)return null;
    var rad=p*DEG_TO_RAD,s=Math.sin(rad),c=Math.cos(rad);
    // H is the virtual camera height. Raising H keeps the far edge of the view
    // inside the flat buffer, so the tilt range is not limited by buffer size.
    var margin=this._viewMargin||32,viewW=this.w||0;
    var Vmax=(TILT_FLAT_H/2)*h+margin-4;
    var HminV=(0.5*h*s*Vmax*c)/Math.max(1e-6,Vmax*c-0.5*h);
    var HminH=0;
    if(viewW>0){
      var Kmax=((TILT_FLAT_W/2)*viewW+margin-4)/(0.5*viewW);
      HminH=Kmax*0.5*h*s/Math.max(1e-6,Kmax-1);
    }
    var H=Math.max(0.42*h,HminV,HminH,0.51*h*s);
    return {s:s,c:c,H:H};
  };
  function tiltForward(t,u,v){
    var d=t.H/t.c - v*t.s;
    if(d<0.001)d=0.001;
    return {x:(t.H/t.c)*u/d, y:t.H*v/d};
  }
  function tiltInverse(t,X,Y){
    var den=t.H*t.c+Y*t.s*t.c;
    if(den<0.0001)return null;
    var d=t.H*t.H/den;
    return {x:X*d*t.c/t.H, y:Y*d/t.H};
  }
  CanvasMap.prototype.project=function(p){
    var a=world(p,this.zoom),c=world(this._effectiveCenter(),this.zoom),dx=a.x-c.x,dy=a.y-c.y,r=-this.bearing*DEG_TO_RAD,co=Math.cos(r),si=Math.sin(r);
    var x=dx*co-dy*si+this.w/2,y=dx*si+dy*co+this.h/2;
    var t=this._tiltParams(this.h);
    if(t){var f=tiltForward(t,x-this.w/2,y-this.h/2);x=this.w/2+f.x;y=this.h/2+f.y;}
    return {x:x,y:y};
  };
  CanvasMap.prototype.unproject=function(p){
    var x=p.x,y=p.y,t=this._tiltParams(this.h);
    if(t){
      var inv=tiltInverse(t,x-this.w/2,y-this.h/2);
      if(!inv)inv={x:0,y:-t.H/t.s*0.98};
      x=this.w/2+inv.x;y=this.h/2+inv.y;
    }
    var c=world(this._effectiveCenter(),this.zoom),dx=x-this.w/2,dy=y-this.h/2,r=this.bearing*DEG_TO_RAD,co=Math.cos(r),si=Math.sin(r);
    return unworld({x:c.x+dx*co-dy*si,y:c.y+dx*si+dy*co},this.zoom);
  };
  CanvasMap.prototype.getBounds=function(){return new Bounds(this.unproject({x:0,y:0}),this.unproject({x:this.w,y:this.h}));};
  CanvasMap.prototype.jumpTo=CanvasMap.prototype.easeTo=CanvasMap.prototype.flyTo=function(o) {
    this._cancelInertia();
    this._glide.dx=0;this._glide.dy=0;this._glide.valid=false;
    if(o.center) this.center=ll(o.center); if(o.zoom!==undefined) this.zoom=Math.max(2,Math.min(24,o.zoom));
    if(o.bearing!==undefined){var previous=this.bearing;this.bearing=((Number(o.bearing)%360)+360)%360;if(previous!==this.bearing)this.fire('rotate',{});}
    if(o.pitch!==undefined){var np=Math.max(0,Math.min(TILT_MAX_PITCH,Number(o.pitch)||0));if(np!==this.pitch){this.pitch=np;this._panState.valid=false;this.fire('pitch',{});}}
    if(o.offset&&(Number(o.offset[0])||Number(o.offset[1]))){
      // Place the given center point at screen center + offset (same meaning as MapLibre).
      var ox=Number(o.offset[0])||0,oy=Number(o.offset[1])||0,tp=this._tiltParams(this.h),u=ox,v=oy;
      if(tp){var inv=tiltInverse(tp,ox,oy);if(inv){u=inv.x;v=inv.y;}}
      var ob=this.bearing*DEG_TO_RAD,owx=u*Math.cos(ob)-v*Math.sin(ob),owy=u*Math.sin(ob)+v*Math.cos(ob),oc=world(this.center,this.zoom);
      this.center=unworld({x:oc.x-owx,y:oc.y-owy},this.zoom);
    }
    this._clamped=false;this.clamp();this.render();this.fire('moveend',{});this.fire('zoomend',{});return this;
  };
  CanvasMap.prototype._minZoomForView=function(){
    if(!this.limits)return 2;
    var b=this.limits,viewW=this.w||this.el.clientWidth,viewH=this.h||this.el.clientHeight;
    if(!viewW||!viewH)return 2;
    var nw0=worldWithN([b.w,b.n],512),se0=worldWithN([b.e,b.s],512);
    var width0=Math.max(1,se0.x-nw0.x),height0=Math.max(1,se0.y-nw0.y);
    // Keep a 25% fit margin so the fallback stops zooming out before a
    // renderer or device viewport can expose space beyond any square edge.
    return Math.max(2,Math.log(Math.max(viewW/width0,viewH/height0)*1.25)/Math.LN2);
  };
  // Two-finger rotation is off while zoomed out. The rotated viewport then
  // does not fit inside the map bounds, so the tile square would show.
  CanvasMap.prototype._canRotateAt=function(zoom){
    if(!this.limits)return true;
    var w=this.w||0,h=this.h||0;
    if(!w||!h)return true;
    var b=this.limits,n=512*Math.pow(2,zoom);
    var nw=worldWithN([b.w,b.n],n),se=worldWithN([b.e,b.s],n);
    var need=(w+h)/Math.SQRT2*1.12;
    return se.x-nw.x>=need&&se.y-nw.y>=need;
  };
  // Half width and height of the rotated viewport, so every corner can be
  // kept inside the map bounds instead of only the axis-aligned box.
  CanvasMap.prototype._viewExtent=function(zoom,bearing){
    if(zoom===undefined)zoom=this.zoom;
    if(bearing===undefined)bearing=this.bearing;
    var w=this.w||0,h=this.h||0,r=bearing*DEG_TO_RAD;
    var c=Math.abs(Math.cos(r)),s=Math.abs(Math.sin(r));
    var ex=(w*c+h*s)/2,ey=(w*s+h*c)/2;
    // A tilted view shows extra ground ahead, so keep a wider margin inside maxBounds.
    if(this.pitch>0.05){ex*=1.6;ey*=2.2;}
    return {x:ex,y:ey};
  };
  CanvasMap.prototype._clampWorldCenter=function(pt,zoom,bearing){
    if(!this.limits)return pt;
    var b=this.limits,n=512*Math.pow(2,zoom);
    var nw=worldWithN([b.w,b.n],n),se=worldWithN([b.e,b.s],n);
    var ext=this._viewExtent(zoom,bearing);
    var minX=nw.x+ext.x,maxX=se.x-ext.x,minY=nw.y+ext.y,maxY=se.y-ext.y;
    // If the view is larger than the bounds, recenter it automatically.
    return {
      x:minX<=maxX?Math.max(minX,Math.min(maxX,pt.x)):(nw.x+se.x)/2,
      y:minY<=maxY?Math.max(minY,Math.min(maxY,pt.y)):(nw.y+se.y)/2
    };
  };
  CanvasMap.prototype.clamp=function(){
    if(!this.limits){this._clamped=true;return;}
    var b=this.limits;
    if(!this.w||!this.h){
      this.center={lng:Math.max(b.w,Math.min(b.e,this.center.lng)),lat:Math.max(b.s,Math.min(b.n,this.center.lat))};
      this._clamped=true;
      return;
    }
    // Keep the whole canvas inside the same maxBounds as MapLibre. If the
    // viewport would be larger than the bounds, zoom in to the fit threshold.
    this.zoom=Math.min(24,Math.max(this.zoom,this._minZoomForView()));
    if(this.bearing!==0&&!this._canRotateAt(this.zoom)){
      this.bearing=0;
      this.fire('rotate',{});
    }
    var n=512*Math.pow(2,this.zoom);
    var center=this._clampWorldCenter(worldWithN(this.center,n),this.zoom,this.bearing);
    var ext=this._viewExtent(this.zoom,this.bearing);
    var nw=worldWithN([b.w,b.n],n),se=worldWithN([b.e,b.s],n);
    // Correct all four edges in geographic coordinates too, for tiny rounding.
    if(se.x-nw.x>=ext.x*2&&se.y-nw.y>=ext.y*2){
      var visibleWest=unworld({x:center.x-ext.x,y:center.y},this.zoom).lng;
      var visibleEast=unworld({x:center.x+ext.x,y:center.y},this.zoom).lng;
      var visibleNorth=unworld({x:center.x,y:center.y-ext.y},this.zoom).lat;
      var visibleSouth=unworld({x:center.x,y:center.y+ext.y},this.zoom).lat;
      if(visibleWest<b.w)center.x=nw.x+ext.x;
      if(visibleEast>b.e)center.x=se.x-ext.x;
      if(visibleNorth>b.n)center.y=nw.y+ext.y;
      if(visibleSouth<b.s)center.y=se.y-ext.y;
    }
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
    return this.jumpTo({center:center,zoom:z,pitch:o.pitch||0});
  };
  CanvasMap.prototype.resize=function(){
    var w=this.el.clientWidth,h=this.el.clientHeight;
    if(!w||!h)return this;
    var d=Math.min(readCanvasResolution(),window.devicePixelRatio||1);
    if(this.w===w&&this.h===h&&this.dpr===d)return this;
    var m=32; // aggressive shrink for Android 8 software rotation performance
    var vw=w+m*2,vh=h+m*2;
    this.w=w;this.h=h;this.dpr=d;this._viewMargin=m;this._vw=vw;this._vh=vh;
    this._view.width=Math.round(vw*d);this._view.height=Math.round(vh*d);
    this._view.style.left=-m+'px';this._view.style.top=-m+'px';
    this._view.style.width=vw+'px';this._view.style.height=vh+'px';
    this._view.style.transform='translate3d(0px,0px,0)';
    if(PERF&&!this._benched){this._benched=true;this._bench();}
    perfLog('DEVICE view='+w+'x'+h+' dpr='+d+' buffer='+this._view.width+'x'+this._view.height);
    if(PERF&&!this._envLogged){this._envLogged=true;this._logEnv();}
    this._cancelInertia();
    this._glide.valid=false;this._glide.dx=0;this._glide.dy=0;
    this._panState.valid=false;
    this._clamped=false;this.clamp();this.render();return this;
  };
  CanvasMap.prototype._computePanBounds=function(cWorld,zoom,bearing){
    if(!this.limits)return null;
    var b=this.limits,n=512*Math.pow(2,zoom);
    var nw=worldWithN([b.w,b.n],n),se=worldWithN([b.e,b.s],n);
    var ext=this._viewExtent(zoom,bearing===undefined?0:bearing);
    var minCX=nw.x+ext.x,maxCX=se.x-ext.x,minCY=nw.y+ext.y,maxCY=se.y-ext.y;
    return {
      minDX:minCX<=maxCX?cWorld.x-maxCX:0,
      maxDX:minCX<=maxCX?cWorld.x-minCX:0,
      minDY:minCY<=maxCY?cWorld.y-maxCY:0,
      maxDY:minCY<=maxCY?cWorld.y-minCY:0
    };
  };
  CanvasMap.prototype.bindInput=function(){
    var self=this,pts={},ptCount=0,drag=null,rect=null,moved=false,pinch=0,pinchAngle=0,pinchMidY=0,samples=[];
    function point(e){return {x:e.clientX-(rect?rect.left:0),y:e.clientY-(rect?rect.top:0)};}
    function distance(){var a=Object.keys(pts);if(a.length<2)return 0;var p=pts[a[0]],q=pts[a[1]];return Math.hypot(p.x-q.x,p.y-q.y);}
    function midY(){var a=Object.keys(pts);if(a.length<2)return 0;return (pts[a[0]].y+pts[a[1]].y)/2;}
    function angle(){var a=Object.keys(pts);if(a.length<2)return 0;var p=pts[a[0]],q=pts[a[1]];return Math.atan2(q.y-p.y,q.x-p.x);}
    function applyPinchGPU(){
      var pv=self._pinchView;if(!pv)return;
      var zScale=Math.pow(2,self.zoom-pv.zoom);
      var rot=(pv.bearing-self.bearing);
      self._view.style.transform='translate3d(0px,0px,0) rotate('+rot+'deg) scale('+zScale+')';
      // Keep DOM markers in sync with the rotating/scaling canvas during pinch
      // so they don't lag behind. Reuse one projection setup for all markers.
      if(self.markers.length){
        var cw=world(self.center,self.zoom),n=512*Math.pow(2,self.zoom);
        var mr=-self.bearing*DEG_TO_RAD,mco=Math.cos(mr),msi=Math.sin(mr),mhw=self.w/2,mhh=self.h/2;
        function markerProj(pt){
          var a=worldPtFor(pt,n),dx=a[0]-cw.x,dy=a[1]-cw.y;
          return {x:dx*mco-dy*msi+mhw,y:dx*msi+dy*mco+mhh};
        }
        for(var i=0;i<self.markers.length;i++)self.markers[i].update(markerProj);
      }
    }
    function sample(t,x,y){
      samples.push({t:t,x:x,y:y});
      while(samples.length>2&&t-samples[0].t>INERTIA_SAMPLE_WINDOW)samples.shift();
      if(samples.length>12)samples.shift();
    }
    // Listen on the container, not the canvas itself: the canvas is scaled and
    // rotated during pinch, while this.el always covers the whole viewport.
    // Ignore events that started on markers/popups/controls above the canvas.
    function isMapTarget(e){return e.target===self.canvas||e.target===self.el;}
    this.el.addEventListener('pointerdown',function(e){
      if(!isMapTarget(e))return;
      self._watch('touch');
      self._cancelInertia();
      self._syncCenterFromGlide();
      samples.length=0;
      rect=self.el.getBoundingClientRect();
      var p=point(e);pts[e.pointerId]=p;
      try{self.el.setPointerCapture(e.pointerId);}catch(err){}
      var cw=world(self.center,self.zoom);
      drag={p:p,lastP:p,c:cw,bounds:self._computePanBounds(cw,self.zoom,self.bearing)};
      moved=false;pinch=distance();pinchAngle=angle();pinchMidY=pinch>0?midY():0;
      self._interacting=true;self._pinching=pinch>0;
      if(self._pinching&&!self._pinchView){
        self._pinchView={zoom:self.zoom,bearing:self.bearing};
      }
    });
    this.el.addEventListener('pointermove',function(e){
      if(!pts[e.pointerId])return;
      var p=point(e);pts[e.pointerId]=p;
      var dist=distance();
      if(dist&&pinch){
        var nextAngle=angle(),delta=(nextAngle-pinchAngle)*RAD_TO_DEG;
        while(delta>180)delta-=360;while(delta<-180)delta+=360;
        self.zoom=Math.max(self._minZoomForView(),Math.min(24,self.zoom+Math.log(dist/pinch)/Math.LN2));
        // Rotation is off while zoomed out so the tile square stays hidden.
        if(self.bearing!==0&&!self._canRotateAt(self.zoom)){
          self.bearing=0;
          self.fire('rotate', {});
        }
        // Keep the exact bearing while pinching. The old 5-degree snap
        // rounded slow rotations back to the old angle, so small turns were
        // lost. The pinch preview uses a CSS transform, so this costs no redraw.
        if(Math.abs(delta) > 0.05&&self._canRotateAt(self.zoom)){
          self.bearing=(self.bearing-delta+360)%360;
          self.fire('rotate', {});
        }
        // Two-finger vertical drag = tilt: drag up for more tilt, drag down to flatten.
        var my=midY(),dyMid=my-pinchMidY;pinchMidY=my;
        var tiltChanged=false;
        if(Math.abs(dyMid)>0.4){
          var np=Math.max(0,Math.min(TILT_MAX_PITCH,self.pitch-dyMid*0.35));
          if(np!==self.pitch){self.pitch=np;self._panState.valid=false;tiltChanged=true;self.fire('pitch',{});}
        }
        pinch=dist;pinchAngle=nextAngle;moved=true;
        self._pinching=true;self._clamped=false;
        if(tiltChanged){
          // Tilt changes the image shape, so drop the CSS pinch preview and redraw.
          self._pinchView=null;
          if(self._pinchApplyFrame){cancelAnimationFrame(self._pinchApplyFrame);self._pinchApplyFrame=0;}
          self.render('tilt-pinch');
          return;
        }
        if(self._pinchView){
          // Coalesce touch moves to one transform write per animation frame.
          if(!self._pinchApplyFrame){
            self._pinchApplyFrame=requestAnimationFrame(function(){
              self._pinchApplyFrame=0;
              if(self._pinchView)applyPinchGPU();
            });
          }
        }
        else{self.render();}
        return;
      }
      if(!drag)return;
      var dx=p.x-drag.p.x,dy=p.y-drag.p.y;
      if(!moved&&(dx*dx+dy*dy)>16){moved=true;self.fire('dragstart',{});}
      if(moved){
        if(self.pitch>0.05){
          // Tilted view: move the ground point under the finger with the finger.
          var cwNow=world(self.center,self.zoom);
          var prevP=drag.lastP||drag.p;
          var wPrev=world(self.unproject(prevP),self.zoom),wNow=world(self.unproject(p),self.zoom);
          var tiltTarget=self._clampWorldCenter({x:cwNow.x-(wNow.x-wPrev.x),y:cwNow.y-(wNow.y-wPrev.y)},self.zoom,self.bearing);
          self.center=unworld(tiltTarget,self.zoom);
          drag.lastP=p;self._clamped=true;
          sample(performance.now(),dx,dy);
          self._glide.valid=false;self._glide.dx=0;self._glide.dy=0;
          self.render('drag-tilt');
          return;
        }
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
            var limit=Math.max(0, g.margin - 8); 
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
          // Stop at the map edge while rotated and recenter the buffer at the edge.
          var rc=self._clampWorldCenter({x:drag.c.x-wx,y:drag.c.y-wy},self.zoom,self.bearing);
          wx=drag.c.x-rc.x;wy=drag.c.y-rc.y;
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
            var rlim=Math.max(0, g.margin - 8);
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
        if(self._pinchApplyFrame){cancelAnimationFrame(self._pinchApplyFrame);self._pinchApplyFrame=0;}
        self._pinchView=null;self._touchEnded=performance.now();
        if(!moved&&e.type==='pointerup'){
          self.fire('click',{point:p,lngLat:self.unproject(p),originalEvent:e});
          if(self._flushPendingTileRedraw())self.render();
        } else {
          var fling=false;
          if(!wasPinching&&e.type==='pointerup'&&samples.length>=2&&!(self.pitch>0.05)){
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
          self._pinching=false;
          if(self._pinchApplyFrame){cancelAnimationFrame(self._pinchApplyFrame);self._pinchApplyFrame=0;}
          self._pinchView=null;
          self._syncCenterFromGlide();
          samples.length=0;
          var remKey=Object.keys(pts)[0],rcw=world(self.center,self.zoom);
          drag={p:pts[remKey],lastP:pts[remKey],c:rcw,bounds:self._computePanBounds(rcw,self.zoom,self.bearing)};
          self.render();
        } else {
          self._pinching=true;
          if(!self._pinchView)self._pinchView={zoom:self.zoom,bearing:self.bearing};
        }
      }
    }
    this.el.addEventListener('pointerup',end);this.el.addEventListener('pointercancel',end);
    this.el.addEventListener('wheel',function(e){if(!isMapTarget(e))return;e.preventDefault();self._wheelZoom(e);},{passive:false});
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
    var rect=this.el.getBoundingClientRect();
    var p={x:e.clientX-rect.left,y:e.clientY-rect.top};
    var anchor=this.unproject(p);
    this.zoom=Math.max(2,Math.min(24,this.zoom+dz));
    var a=world(anchor,this.zoom),r=this.bearing*DEG_TO_RAD,co=Math.cos(r),si=Math.sin(r);
    var ox=p.x-this.w/2,oy=p.y-this.h/2;
    var tw=this._tiltParams(this.h);
    if(tw){var invw=tiltInverse(tw,ox,oy);if(invw){ox=invw.x;oy=invw.y;}}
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
  CanvasMap.prototype._logEnv=function(){
    var ua='';
    try{ua=String(navigator.userAgent||'').replace(/\s+/g,' ');}catch(e){}
    var loaf=false;
    try{loaf=!!(typeof PerformanceObserver!=='undefined'&&PerformanceObserver.supportedEntryTypes&&PerformanceObserver.supportedEntryTypes.indexOf('long-animation-frame')>=0);}catch(e){}
    perfLog('ENV ua='+ua+' cores='+(navigator.hardwareConcurrency||'?')+' decomp='+(typeof DecompressionStream!=='undefined'?'stream':'sync')+' loaf='+(loaf?'1':'0'));
  };
  CanvasMap.prototype._instrumentArchive=function(){
    var archive=this.archive;if(!archive)return;
    var src=archive.source;
    if(src&&typeof src.getBytes==='function'){
      var origBytes=src.getBytes.bind(src);
      src.getBytes=function(offset,length,signal,etag){
        var t0=performance.now();
        var p=origBytes(offset,length,signal,etag);
        if(p&&typeof p.then==='function'){
          return p.then(function(res){
            var took=performance.now()-t0;
            perfStat('rangeFetch',took);
            if(took>50)perfLog('RANGE off='+offset+' len='+length+' took='+ms(took)+'ms');
            return res;
          });
        }
        return p;
      };
    }
    if(typeof archive.decompress==='function'){
      var origDec=archive.decompress.bind(archive),firstDec=true;
      archive.decompress=function(buf,compression){
        // pmtiles.defaultDecompress picks the same path: gzip uses
        // DecompressionStream when present, otherwise synchronous fflate.
        var mode=compression===2?(typeof DecompressionStream!=='undefined'?'stream':'sync'):'none';
        var bytes=Math.round(((buf&&buf.byteLength)||0)/1024);
        var t0=performance.now();
        var out=origDec(buf,compression);
        var callMs=performance.now()-t0;
        if(mode==='sync'){
          perfStat('tileDecompressMain',callMs);
          perfSpan('decompSync',t0,t0+callMs);
          if(firstDec||callMs>SLOW_DRAW_MS)perfLog('DECOMP mode=sync ms='+ms(callMs)+' bytes='+bytes+'KB');
          firstDec=false;
          return out;
        }
        if(mode==='stream'&&out&&typeof out.then==='function'){
          return out.then(function(res){
            var total=performance.now()-t0;
            perfStat('tileDecompress',total);
            if(firstDec||total>60)perfLog('DECOMP mode=stream ms='+ms(total)+' setup='+ms(callMs)+' bytes='+bytes+'KB');
            firstDec=false;
            return res;
          });
        }
        if(firstDec){perfLog('DECOMP mode='+mode+' ms='+ms(callMs)+' bytes='+bytes+'KB');firstDec=false;}
        return out;
      };
    }
  };
  CanvasMap.prototype._observePerf=function(){
    if(!PERF||typeof PerformanceObserver==='undefined')return;
    var self=this,types=[];
    try{types=PerformanceObserver.supportedEntryTypes||[];}catch(e){}
    try{
      new PerformanceObserver(function(list){
        list.getEntries().forEach(function(e){
          if(e.duration<50)return;
          var s=e.startTime,end=s+e.duration;
          perfLog('LONGTASK dur='+ms(e.duration)+' phase='+self._perfPhase()+' ops='+perfOpsDuring(s,end)+
            ' zoom='+self.zoom.toFixed(2)+
            ' tileReq='+self._tileReq+' tileDone='+self._tileDone+' pending='+Object.keys(self.pending).length+
            ' decodeJobs='+Object.keys(tileDecodeJobs).length+' queue='+self._queue.length+
            ' draws='+self._pDraws+' glides='+self._pGlides);
        });
      }).observe({entryTypes:['longtask']});
    }catch(e){}
    try{
      if(types.indexOf('long-animation-frame')<0)return;
      new PerformanceObserver(function(list){
        list.getEntries().forEach(function(e){
          if(e.duration<50)return;
          var scripts=e.scripts||[],top=null;
          for(var i=0;i<scripts.length;i++)if(!top||(scripts[i].duration||0)>(top.duration||0))top=scripts[i];
          var src='';
          if(top){
            var u=String(top.sourceURL||'').split('/').pop();
            src=' fn='+(top.sourceFunctionName||top.invoker||'?')+' at='+u+':'+(top.sourceCharPosition||0)+
              ' scriptMs='+ms(top.duration||0)+(top.forcedStyleAndLayoutDuration?' forcedStyleMs='+ms(top.forcedStyleAndLayoutDuration):'');
          }
          var end=e.startTime+e.duration;
          var renderMs=e.renderStart?Math.max(0,end-e.renderStart):0;
          var styleMs=e.styleAndLayoutStart?Math.max(0,end-e.styleAndLayoutStart):0;
          perfLog('LOAF dur='+ms(e.duration)+' render='+ms(renderMs)+' styleLayout='+ms(styleMs)+' block='+ms(e.blockingDuration||0)+
            ' phase='+self._perfPhase()+' ops='+perfOpsDuring(e.startTime,end)+' zoom='+self.zoom.toFixed(2)+src);
        });
      }).observe({type:'long-animation-frame',buffered:false});
    }catch(e){}
  };
  CanvasMap.prototype._perfPhase=function(){
    if(this._benchRunning)return 'bench';
    if(this._pinching)return 'pinch';
    if(this._inertia)return 'inertia';
    if(this._interacting)return 'drag';
    if(this.frame)return 'draw';
    if(this._job||this._queue.length)return 'tile';
    if(this._tileRedrawTimer)return 'tilewait';
    return 'idle';
  };
  CanvasMap.prototype._rangeBench=function(){
    var self=this;
    if(self._rangeBenched)return;
    if(self._interacting||self._inertia||self.frame||self._benchRunning){setTimeout(function(){self._rangeBench();},500);return;}
    self._rangeBenched=true;self._rangeBenchActive=true;
    var url=new URL('./data/pmtiles/tunis.pmtiles',location.href).href;
    var offsets=[0,2*1024*1024,4*1024*1024,8*1024*1024],len=65536,i=0,parts=[];
    function next(){
      if(i>=offsets.length){self._rangeBenchActive=false;perfLog('RANGEBENCH '+parts.join(' '));return;}
      var off=offsets[i++],t0=performance.now();
      fetch(url,{cache:'no-store',headers:{Range:'bytes='+off+'-'+(off+len-1)}}).then(function(r){
        var status=r.status,cr=r.headers.get('Content-Range')||'',cl=r.headers.get('Content-Length')||'';
        return r.arrayBuffer().then(function(b){
          var took=performance.now()-t0;
          if(off===0)perfLog('RANGEBENCH meta status='+status+' contentRange='+cr+' contentLength='+cl+' decomp='+(typeof DecompressionStream!=='undefined'?'stream':'sync'));
          parts.push('off'+(off/(1024*1024))+'M='+ms(took)+'ms('+b.byteLength+'B)');
          next();
        });
      }).catch(function(e){
        parts.push('off'+(off/(1024*1024))+'M=ERR('+(e&&e.message)+')');
        next();
      });
    }
    next();
  };
  // Measures real frame gaps during a gesture. This also catches GPU/raster
  // stalls that the JavaScript timings inside draw() cannot see.
  // Once, when idle: compare empty frames, moving the map layer, and alternate
  // presentation strategies. No map drawing happens during phases, so a slow
  // result points at the device's compositor / canvas upload path.
  CanvasMap.prototype._bench=function(delay){
    var self=this;
    setTimeout(function(){
      if(self._interacting||self._inertia||self.frame||self._tileRedrawTimer||self._rangeBenchActive){self._bench(1500);return;}
      var view=self._view,m=self._viewMargin||0,vw=self._vw||self.w,vh=self._vh||self.h,w=self.w,h=self.h,dpr=self.dpr||1;
      var startDrawn=self._drawn;
      var phases=[['idle',15],['moving',15],['noWillChange',10],['leftTop',10],['pinch',10],['smallLayer',10],['blit',10]];
      var pi=0,idleLine='',snap=null;
      self._benchRunning=true;
      function restore(){
        var rm=self._viewMargin||0,rvw=self._vw||self.w,rvh=self._vh||self.h,rdpr=self.dpr||1;
        view.style.transform='translate3d(0px,0px,0)';
        view.style.willChange='transform';
        view.style.left=-rm+'px';view.style.top=-rm+'px';
        view.style.width=rvw+'px';view.style.height=rvh+'px';
        if(self._vctx)self._vctx.setTransform(rdpr,0,0,rdpr,rm*rdpr,rm*rdpr);
      }
      function setup(name){
        restore();
        if(name==='leftTop'||name==='blit')view.style.transform='none';
        if(name==='noWillChange'||name==='leftTop'||name==='blit')view.style.willChange='auto';
        if(name==='smallLayer'){view.style.width=w+'px';view.style.height=h+'px';view.style.left='0px';view.style.top='0px';}
        else if(name==='blit'){
          try{
            var bw=Math.max(1,Math.round(w*dpr)),bh=Math.max(1,Math.round(h*dpr));
            snap=document.createElement('canvas');snap.width=bw;snap.height=bh;
            snap.getContext('2d').drawImage(view,Math.round(m*dpr),Math.round(m*dpr),bw,bh,0,0,bw,bh);
          }catch(e){snap=null;}
        }
      }
      function apply(name,i){
        if(name==='moving'||name==='noWillChange'||name==='smallLayer'){
          view.style.transform='translate3d('+(i%2)+'px,0px,0)';
        }else if(name==='leftTop'){
          view.style.left=(-m+(i%2))+'px';view.style.top=-m+'px';
        }else if(name==='pinch'){
          view.style.transform='translate3d(0px,0px,0) rotate('+(i%2?0.4:-0.4)+'deg) scale('+(i%2?1.02:1)+')';
        }else if(name==='blit'&&snap){
          var ctx=self._vctx;
          if(ctx){ctx.setTransform(1,0,0,1,0,0);ctx.drawImage(snap,i%2,0);}
        }
      }
      function abort(){
        self._benchRunning=false;snap=null;
        restore();
        self.render('bench-restore');
        self._bench(1500);
      }
      function runPhase(name,n){
        setup(name);
        var count=0,t0=0,warm=false;
        function frame(t){
          if(self._interacting||self._inertia||self._drawn!==startDrawn){abort();return;}
          if(!warm){
            // One warm-up frame lets style/layout settle after the phase switch.
            warm=true;apply(name,0);
            requestAnimationFrame(frame);
            return;
          }
          if(count===0)t0=t;
          if(count<n)apply(name,count+1);
          count++;
          if(count>n){
            var label=(name==='idle'?'idleFrame':name==='moving'?'movingMapFrame':name)+'='+ms((t-t0)/n)+'ms';
            if(name==='idle'){idleLine=label;}
            else if(name==='moving'){perfLog('BENCH '+idleLine+' '+label);}
            else{perfLog('BENCH2 '+label);}
            pi++;
            if(pi>=phases.length){
              self._benchRunning=false;snap=null;
              restore();
              self.render('bench-restore');
              return;
            }
            runPhase(phases[pi][0],phases[pi][1]);
            return;
          }
          requestAnimationFrame(frame);
        }
        requestAnimationFrame(frame);
      }
      runPhase(phases[0][0],phases[0][1]);
    },delay===undefined?8000:delay);
  };
  CanvasMap.prototype._watch=function(kind){
    this._watchUntil=performance.now()+300;
    if(!PERF||this._watching)return;
    this._watching=true;
    var self=this,start=performance.now(),prev=start,frames=0,janks=0,worst=0;
    this._pGlides=0;this._pDraws=0;this._pMaxDecodeQ=0;
    var req0=this._tileReq,done0=this._tileDone,stale0=this._tileStale;
    function tick(){
      var t=performance.now(),gap=t-prev;prev=t;frames++;
      var dq=Object.keys(tileDecodeJobs).length;if(dq>self._pMaxDecodeQ)self._pMaxDecodeQ=dq;
      if(gap>worst)worst=gap;
      if(gap>JANK_MS){janks++;perfStat('jankGap',gap);perfLog('JANK gap='+ms(gap)+'ms during='+kind+' zoom='+self.zoom.toFixed(2));}
      if(self._interacting||self._inertia||t<self._watchUntil){requestAnimationFrame(tick);return;}
      self._watching=false;
      perfLog('GESTURE '+kind+' fps='+ms(frames*1000/Math.max(1,t-start))+' jankFrames='+janks+'/'+frames+' worstGap='+ms(worst)+'ms fullRedraws='+self._pDraws+' cheapGlides='+self._pGlides+
        ' tileReq='+(self._tileReq-req0)+' tileDone='+(self._tileDone-done0)+' tileStale='+(self._tileStale-stale0)+
        ' maxDecodeQ='+self._pMaxDecodeQ+' pending='+Object.keys(self.pending).length);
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
      this._tileReq++;
      this._fetchQueue.push({z:z,x:x,y:y,key:key,start:function(){
      var asked=performance.now();
      // Without DecompressionStream, getZxy still unzips (slower, on this thread).
      var raw=typeof DecompressionStream!=='undefined'&&typeof self.archive.getZxyRaw==='function';
      var finished=false;
      function settle(){if(finished)return;finished=true;self._inFlight--;self._startFetches();}
      (raw?self.archive.getZxyRaw(z,x,y):self.archive.getZxy(z,x,y)).then(function(t){
        var fetchCbStart=performance.now();
        if(!t){self.cache[key]=false;delete self.pending[key];self._tileDone++;if(self._viewKeys&&!self._viewKeys[key])self._tileStale++;perfSpan('fetchCb',fetchCbStart,performance.now());settle();return;}
        var got=performance.now();
        decodeTileAsync(t.data,t.compression,function(decoded,decodeMs,workerUsed,decodeError){
          settle();
          var decodeDeliveryMs=performance.now()-got;
          perfStat('tileFetch',got-asked);
          perfStat(workerUsed?'tileDecodeWorker':'tileDecodeMain',decodeMs);
          if(workerUsed)perfStat('tileDecodeDelivery',decodeDeliveryMs);
          self._tileDone++;
          if(self._viewKeys&&!self._viewKeys[key])self._tileStale++;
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
          self._tilesPendingRedraw=true;
          self._scheduleTileRedraw();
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
        }, self);
        var dq=Object.keys(tileDecodeJobs).length;
        if(dq>self._pMaxDecodeQ)self._pMaxDecodeQ=dq;
        perfSpan('fetchCb',fetchCbStart,performance.now());
      }).catch(function(e){delete self.pending[key];console.warn('[Atlas Canvas] '+e.message);settle();});
      }});
    }
    return null;
  };
  // Distance of a tile from the screen centre, in tiles.
  CanvasMap.prototype._tileDistance=function(z,x,y){
    var c=worldWithN(this.center,1),n=Math.pow(2,z),dx=x+0.5-c.x*n,dy=y+0.5-c.y*n;
    return dx*dx+dy*dy;
  };
  // At most MAX_TILES_IN_FLIGHT tiles load at once, nearest to the centre first.
  CanvasMap.prototype._startFetches=function(){
    var q=this._fetchQueue;
    while(this._inFlight<MAX_TILES_IN_FLIGHT&&q.length){
      var best=0,bestD=Infinity;
      for(var i=0;i<q.length;i++){var d=this._tileDistance(q[i].z,q[i].x,q[i].y);if(d<bestD){bestD=d;best=i;}}
      var job=q.splice(best,1)[0];
      this._inFlight++;job.start();
    }
  };
  // Forget requests that never started; the next frame asks again if still needed.
  CanvasMap.prototype._dropQueuedFetches=function(){
    for(var i=0;i<this._fetchQueue.length;i++){delete this.pending[this._fetchQueue[i].key];this._tileReq--;}
    this._fetchQueue.length=0;
  };
  CanvasMap.prototype._scheduleTileRedraw=function(){
    var self=this;
    if(this._tileRedrawTimer)return;
    this._tileRedrawTimer=setTimeout(function(){
      self._tileRedrawTimer=0;
      // During a gesture the flag stays set, and the gesture end redraws.
      if(self._interacting||self._inertia)return;
      if(self._flushPendingTileRedraw())self.render('tile-loaded');
    },TILE_REDRAW_BATCH_MS);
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
        var textLower=hasText?text.trim().toLowerCase():'';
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
          iconColor:p['icon-color']||'#000',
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
  CanvasMap.prototype._cachedLabelSprite=function(text,textSize,textColor,haloColor,haloWidth,dpr){
    if(this._labelSpriteDpr!==dpr)return null;
    var key=textSize+'|'+textColor+'|'+haloColor+'|'+haloWidth+'|'+text;
    var cached=this._labelSprites[key];
    if(cached)this._touchLRU(this._labelSpriteOrder,key);
    return cached||null;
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
    if(haloWidth>0){
      lctx.strokeStyle=haloColor;
      lctx.lineWidth=haloWidth;
      lctx.strokeText(text,ax,ay);
    }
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
  // Sprites in sprites.png are SDF (signed distance field) images, like the
  // ones MapLibre renders in WebGL. Drawing the sheet directly shows the soft
  // distance field, so icons look hazy. Turn each icon into a crisp, tinted
  // raster once and cache it. The cached size is fixed, so it stays sharp at
  // any on-screen icon size and pixel density.
  CanvasMap.prototype._getCrispIcon=function(iconId,color){
    if(!this._iconSprites){this._iconSprites={};this._iconOrder=[];}
    var sprite=this.spriteIndex&&this.spriteIndex[iconId];
    var img=this.spriteImage;
    if(!sprite||!img||!img.complete||!img.naturalWidth)return null;
    var col=color||'#000';
    var key=iconId+'|'+col;
    var cached=this._iconSprites[key];
    if(cached){this._touchLRU(this._iconOrder,key);return cached;}
    var r=0,g=0,b=0;
    if(col.charAt(0)==='#'){
      var hex=col.slice(1);
      if(hex.length===3){r=parseInt(hex[0]+hex[0],16);g=parseInt(hex[1]+hex[1],16);b=parseInt(hex[2]+hex[2],16);}
      else if(hex.length>=6){r=parseInt(hex.slice(0,2),16);g=parseInt(hex.slice(2,4),16);b=parseInt(hex.slice(4,6),16);}
    }else{
      var m=/rgba?\(\s*(\d+)[ ,]+(\d+)[ ,]+(\d+)/.exec(col);
      if(m){r=Number(m[1]);g=Number(m[2]);b=Number(m[3]);}
    }
    var SZ=128;
    var cv=document.createElement('canvas');cv.width=SZ;cv.height=SZ;
    var ictx=cv.getContext('2d',{willReadFrequently:true});
    if(!ictx)return null;
    try{
      ictx.imageSmoothingEnabled=true;
      ictx.drawImage(img,sprite.x,sprite.y,sprite.width,sprite.height,0,0,SZ,SZ);
      if(sprite.sdf!==false){
        // MapLibre's SDF threshold: alpha 0.75 is the glyph edge.
        var imgData=ictx.getImageData(0,0,SZ,SZ);
        var d=imgData.data;
        var lo=0.66,hi=0.82,span=hi-lo;
        for(var i=0;i<d.length;i+=4){
          var a=(d[i+3]/255-lo)/span;
          if(a<0)a=0;else if(a>1)a=1;
          d[i]=r;d[i+1]=g;d[i+2]=b;
          d[i+3]=Math.round(a*a*(3-2*a)*255);
        }
        ictx.putImageData(imgData,0,0);
      }
    }catch(e){console.warn('[Atlas Canvas] Icon '+iconId+': '+e.message);return null;}
    this._iconSprites[key]=cv;
    this._touchLRU(this._iconOrder,key);
    while(this._iconOrder.length>MAX_ICON_SPRITES){delete this._iconSprites[this._iconOrder.shift()];}
    return cv;
  };
  CanvasMap.prototype._drawVectorGeomLayerSet=function(targetCtx,data,z,paintZoom,size,clipMinX,clipMinY,clipMaxX,clipMaxY,usePathCache,job){
    var geomLayers=this._omtGeomLayers;
    var i,j,l,fs,f,p,color,shape,opacity,lineWidth,dash,hadDash;
    var doCull=clipMinX!==undefined;
    var lastStroke='',lastFill='',lastLW=-1,lastAlpha=1;
    // Paths are cached in a fixed 256-unit tile space; scale them to the
    // current tile size here so zooming reuses the same Path2D objects.
    var geomScale=size/256;
    targetCtx.save();
    targetCtx.scale(geomScale,geomScale);
    targetCtx.lineJoin='round';targetCtx.lineCap='round';
    var done=0;
    for(i=job?job.i:0;i<geomLayers.length;i++){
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
      for(j=job&&i===job.i?job.j:0;j<fs.length;j++){
        // Out of time: remember where we are. Always make some progress first.
        if(job&&++done>1&&(done&1)===0&&performance.now()>job.deadline){
          job.i=i;job.j=j;
          targetCtx.restore();
          return false;
        }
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
        shape=(usePathCache&&!isCircle)?cachedMvtPath(f,isFill):null;
        if(!shape){
          targetCtx.beginPath();
          var invExt=256/f.extent;
          var circleR=isCircle?2/geomScale:0;
          for(var pi=0;pi<f.paths.length;pi++){
            var path=f.paths[pi];
            for(var ki=0;ki<path.length;ki++){
              var pt=path[ki],px=pt[0]*invExt,py=pt[1]*invExt;
              if(isCircle){targetCtx.moveTo(px+circleR,py);targetCtx.arc(px,py,circleR,0,Math.PI*2);}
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
          var userLW=lineWidth/geomScale;
          if(lastStroke!==color){targetCtx.strokeStyle=color;lastStroke=color;}
          if(lastLW!==lineWidth){targetCtx.lineWidth=userLW;lastLW=lineWidth;}
          dash=constDash||(hasStopsDash?expr(dashSpec,f.properties,paintZoom,f.type):null);
          hadDash=Array.isArray(dash);
          if(hadDash){
            var scaledDash=[];
            for(var di=0;di<dash.length;di++)scaledDash.push(Number(dash[di])*userLW);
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
    targetCtx.restore();
    return true;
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
  // Builds queued tile images in short slices, off screen. The visible map is
  // only repainted when a batch is ready, not after every slice.
  CanvasMap.prototype._pumpTiles=function(){
    var self=this;
    if(this._pumpTimer)return;
    this._pumpTimer=setTimeout(function(){
      self._pumpTimer=0;
      if(self._interacting||self._inertia){self._tilesPendingRedraw=true;return;}
      var start=performance.now(),job=self._job;
      // Drop a half-built tile the latest frame no longer asks for.
      if(job&&!self._queue.some(function(q){return q.key===job.key&&q.zoomKey===job.zoomKey&&job.styleVersion===self._styleVersion;}))job=null;
      if(!job){
        var next=self._queue[0];
        if(next){
          var bmW=Math.max(1,Math.round(next.size*(self.dpr||1)));
          var cv=document.createElement('canvas');cv.width=bmW;cv.height=bmW;
          var cx=cv.getContext('2d',{alpha:false})||cv.getContext('2d');
          cx.setTransform(bmW/next.size,0,0,bmW/next.size,0,0);
          cx.fillStyle=self._bgColor;cx.fillRect(0,0,next.size,next.size);
          job={key:next.key,zoomKey:next.zoomKey,z:next.z,size:next.size,data:next.data,canvas:cv,ctx:cx,px:bmW*bmW,styleVersion:self._styleVersion,i:0,j:0,spent:0,slices:0,worst:0};
        }
      }
      self._job=job;
      if(job){
        self._syncLayerLists();
        job.deadline=start+TILE_SLICE_MS;
        // Labels are collected in a later slice if geometry used up this one.
        if(!job.drawn)job.drawn=self._drawVectorGeomLayerSet(job.ctx,job.data,job.z,job.zoomKey,job.size,undefined,undefined,undefined,undefined,true,job);
        var finished=job.drawn&&performance.now()<job.deadline;
        if(job.drawn&&job.waited)finished=true;
        job.waited=job.drawn;
        var symbols=finished&&self._getTileSymbols(job.key,job.data,job.z,job.zoomKey);
        var took=performance.now()-start;
        job.spent+=took;job.slices++;job.worst=Math.max(job.worst,took);
        perfStat('tileSlice',took);
        if(finished){
          self.tileBitmaps[job.key]={canvas:job.canvas,ctx:job.ctx,styleVersion:job.styleVersion,zoomKey:job.zoomKey,size:job.size,px:job.px,symbols:symbols,frame:self._frameId};
          self._touchLRU(self.tileBitmapOrder,job.key);
          self._evictTileBitmaps();
          if(job.spent>50)perfLog('TILEBUILD '+job.key+' total='+ms(job.spent)+'ms slices='+job.slices+' worstSlice='+ms(job.worst)+'ms');
          self._queue=self._queue.filter(function(q){return q.key!==job.key;});
          self._job=null;self._unshown++;
        }
      }
      if(self._unshown&&(!self._queue.length||performance.now()-self._shownAt>TILE_PRESENT_MS)){
        self._unshown=0;self._shownAt=performance.now();
        self._glide.valid=false;
        self.render('tiles-ready');
      }
      perfSpan('tileSlice',start,performance.now());
      if(self._queue.length)self._pumpTiles();
    },0);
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
  // Warp the flat frame (drawn into _tiltCanvas) onto the visible view with a
  // ground-plane perspective. The screen is split into thin horizontal strips;
  // inside one strip the perspective is close to a straight scale + shift.
  CanvasMap.prototype._paintTilt=function(viewCtx,t,W,H,margin,dpr,fw,fh){
    var cw=viewCtx.canvas.width,ch=viewCtx.canvas.height;
    viewCtx.setTransform(1,0,0,1,0,0);
    viewCtx.globalAlpha=1;
    viewCtx.imageSmoothingEnabled=true;
    viewCtx.fillStyle=this._bgColor||'#f8f4f0';
    viewCtx.fillRect(0,0,cw,ch);
    var src=this._tiltCanvas;
    if(!src)return;
    var halfW=W/2,halfH=H/2,Hh=t.H,s=t.s,c=t.c;
    var fcx=fw/2,fcy=fh/2;
    var srcW=src.width,srcH=src.height;
    // Use whole device-pixel rows for the strips. Then strip edges meet
    // exactly, with no half-covered seam rows, and the strip is thin enough
    // that the horizontal scale does not jump between strips.
    var stepDev=Math.max(1,Math.round(2*dpr));
    for(var dy=0;dy<ch;dy+=stepDev){
      var dy1=Math.min(ch,dy+stepDev);
      var Y0=dy/dpr-margin-halfH,Y1=dy1/dpr-margin-halfH;
      var d0d=Hh*c+Y0*s*c,d1d=Hh*c+Y1*s*c;
      if(d0d<=0.0001||d1d<=0.0001)continue;
      var dm=Hh*Hh/(Hh*c+((Y0+Y1)/2)*s*c);
      var sc=dm*c/Hh,halfSrc=halfW*sc;
      var v0=Y0*(Hh*Hh/d0d)/Hh,v1=Y1*(Hh*Hh/d1d)/Hh;
      if(v1<=v0)v1=v0+0.05;
      var sx=(margin+fcx-halfSrc)*dpr,sw=2*halfSrc*dpr;
      var sy=(margin+fcy+v0)*dpr,sh=(v1-v0)*dpr;
      var dx=0,dw=cw;
      // Keep the source window inside the flat buffer.
      if(sx<0){var cutL=-sx;dx+=cutL/sw*cw;dw-=cutL/sw*cw;sw-=cutL;sx=0;}
      if(sx+sw>srcW){var cutR=sx+sw-srcW;dw-=cutR/sw*cw;sw=srcW-sx;}
      if(sy<0){var cutT=-sy;sh-=cutT;sy=0;}
      if(sy+sh>srcH){sh=srcH-sy;}
      if(sw<=0||sh<=0||dw<=0||dy1<=dy)continue;
      viewCtx.drawImage(src,sx,sy,sw,sh,dx,dy,dw,dy1-dy);
    }
  };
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
    var viewCtx=this._vctx;if(!viewCtx||!this.w||!this.h)return;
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
    var realW=this.w,realH=this.h,realVW=this._vw,realVH=this._vh;
    var margin=this._viewMargin||0;
    var tilt=this._tiltParams(realH);
    var ctx=viewCtx,fw=0,fh=0;
    if(tilt){
      // Tilted frame: draw the flat map into a larger off-screen buffer first.
      fw=Math.round(realW*TILT_FLAT_W);fh=Math.round(realH*TILT_FLAT_H);
      var fdpr=this.dpr||1;
      var tcw=Math.round((fw+3*margin)*fdpr),tch=Math.round((fh+3*margin)*fdpr);
      if(!this._tiltCanvas){
        this._tiltCanvas=document.createElement('canvas');
        try{this._tiltCtx=this._tiltCanvas.getContext('2d',{alpha:false})||this._tiltCanvas.getContext('2d');}
        catch(e){this._tiltCtx=this._tiltCanvas.getContext('2d');}
      }
      if(this._tiltCanvas.width!==tcw||this._tiltCanvas.height!==tch){this._tiltCanvas.width=tcw;this._tiltCanvas.height=tch;}
      ctx=this._tiltCtx;
      this.w=fw;this.h=fh;this._vw=fw+2*margin;this._vh=fh+2*margin;
      this._panState.valid=false;
    }
    var self=this,w=this.w,h=this.h,halfW=w/2,halfH=h/2;
    var vw=this._vw||w,vh=this._vh||h;
    function toScreenPoint(x,y){
      if(!tilt)return {x:x,y:y};
      var f=tiltForward(tilt,x-fw/2,y-fh/2);
      return {x:realW/2+f.x,y:realH/2+f.y};
    }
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
    var offlinePlaceLabelPositions=[],offlinePlaceCell=28;
    var offlinePlaceIdx=null;
    if(zoom>=this.placeLabelMinZoom){
      // Reuse the same spatial index that draws places-labels instead of
      // rebuilding a second world grid synchronously on the first high-zoom frame.
      var offlinePlaceSource=this.sources['places-labels'];
      var offlineIdxCandidate=ensureGeoPointIndex(offlinePlaceSource);
      if(offlineIdxCandidate&&offlineIdxCandidate.complete)offlinePlaceIdx=offlineIdxCandidate;
    }
    function isNearOfflinePlace(x,y){
      if(!offlinePlaceIdx)return false;
      // Rotate the screen point back, then compare in normalized-world cells.
      var sx=x-halfW,sy=y-halfH;
      var qx=(centerW.x+sx*bco+sy*bsi)/worldN,qy=(centerW.y-sx*bsi+sy*bco)/worldN;
      return geoIndexNear(offlinePlaceIdx,qx,qy,offlinePlaceCell/worldN);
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
    var tiles=[],tileCount=Math.pow(2,z),staleRebuilds=0,needsRefinement=false,heldSharpen=false,wanted=[],viewKeys=Object.create(null);
    var canRasterizeTiles=!this._interacting&&!this._inertia&&!this._pinching;
    var xStart=Math.floor((left-margin/scale)/256),xEnd=Math.floor((left+(w+margin)/scale)/256);
    var yStart=Math.floor((top-margin/scale)/256),yEnd=Math.floor((top+(h+margin)/scale)/256);
    var tileKeys=useDirectVector?[]:null;
    var t0=performance.now(),pMissing=0;
    this._dropQueuedFetches();
    for(var tx=xStart;tx<=xEnd;tx++)
      for(var ty=yStart;ty<=yEnd;ty++){
        if(tx<0||ty<0||tx>=tileCount||ty>=tileCount)continue;
        var key='v'+z+'/'+tx+'/'+ty;
        viewKeys[key]=1;
        var tile=this.tile(z,tx,ty);
        if(!tile){if(tile===null)pMissing++;continue;}
        if(useDirectVector){
          tileKeys.push(key);
          tiles.push({data:tile,symbols:this._getTileSymbols(key,tile,z,zoomKey),x:(tx*256-left)*scale,y:(ty*256-top)*scale});
        } else {
          var bm=this.tileBitmaps[key];
          var stale=!bm||bm.styleVersion!==this._styleVersion||bm.zoomKey!==zoomKey;
          if(stale){
            // Missing and stale tiles share one strict per-frame raster budget.
            // During touch/inertia, keep the last cached bitmap as a temporary
            // scaled stand-in and postpone all expensive rasterization until idle.
            if(bm&&bm.styleVersion===this._styleVersion&&performance.now()-this._touchEnded<SHARPEN_AFTER_TOUCH_MS)heldSharpen=true;
            else if(canRasterizeTiles)wanted.push({key:key,zoomKey:zoomKey,z:z,size:size,data:tile});
            else needsRefinement=true;
          } else {
            this._touchLRU(this.tileBitmapOrder,key);
          }
          // A bitmap from an older zoom is safe as a temporary visual preview.
          // A missing or old-style bitmap is not: leave that tile as background.
          if(!bm||bm.styleVersion!==this._styleVersion)continue;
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
    var gesturing=this._pinching||this._interacting||this._inertia;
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
            var crisp=self._getCrispIcon(sym.icon,sym.iconColor);
            if(crisp)ctx.drawImage(crisp,drawX-iw/2,drawY-ih/2,iw,ih);
            else ctx.drawImage(this.spriteImage,sprite.x,sprite.y,sprite.width,sprite.height,drawX-iw/2,drawY-ih/2,iw,ih);
          }
        }
        // Keep labels visible while dragging/flinging: use already cached
        // sprites only, so no new text canvas is built inside a gesture.
        if(sym.text && !self._pinching){
          var lsp=gesturing
            ?this._cachedLabelSprite(sym.text,sym.textSize,sym.textColor,sym.haloColor,sym.haloWidth,dpr)
            :this._getLabelSprite(sym.text,sym.textSize,sym.textColor,sym.haloColor,sym.haloWidth,dpr);
          if(lsp)ctx.drawImage(lsp.canvas,drawX-lsp.anchorX,drawY-lsp.anchorY,lsp.w,lsp.h);
        }
      }
    }
    if(hasBearing)ctx.restore();

    var pLabels=performance.now();

    // 3. Draw GeoJSON overlays (routes, arrows, dynamic markers/labels).
    // Indexed point sources only return features in the padded viewport.
    var routeLineMs=0,routeArrowMs=0,overlayPoints=0;
    var geoQueryCache=Object.create(null);
    var geoPad=64;
    var gq0x=minVX-geoPad,gq0y=minVY-geoPad,gq1x=maxVX+geoPad,gq1y=maxVY+geoPad;
    var gCorners=[[gq0x,gq0y],[gq1x,gq0y],[gq1x,gq1y],[gq0x,gq1y]];
    var gnx0=Infinity,gny0=Infinity,gnx1=-Infinity,gny1=-Infinity;
    for(var gci=0;gci<4;gci++){
      var gcdx=gCorners[gci][0]-halfW,gcdy=gCorners[gci][1]-halfH;
      var gnx=(centerW.x+gcdx*bco+gcdy*bsi)/worldN;
      var gny=(centerW.y-gcdx*bsi+gcdy*bco)/worldN;
      if(gnx<gnx0)gnx0=gnx;if(gnx>gnx1)gnx1=gnx;
      if(gny<gny0)gny0=gny;if(gny>gny1)gny1=gny;
    }
    var geoLayers=this._geoLayers;
      // Skip expensive route/overlay drawing during active pinch/rotate to save CPU
      if(!this._pinching){
      if(!self._pinching){
      for(var gi=0;gi<geoLayers.length;gi++){
      var l=geoLayers[gi];
      var s=self.sources[l.source];
      if(!s||s.type!=='geojson'||!s.data||!self.layerVisible(l))continue;
      var geoIdx=ensureGeoPointIndex(s);
      var features=null,candidates=null;
      if(geoIdx&&geoIdx.complete){
        var qc=geoQueryCache[l.source];
        if(!qc)qc=geoQueryCache[l.source]=queryGeoPointIndex(geoIdx,gnx0,gny0,gnx1,gny1);
        candidates=qc;
      }else{
        features=featureArrayOf(s.data)||[];
      }
      var list=candidates||features;
      var p=l.paint||{},layout=l.layout||{};
      for(var fi=0;fi<list.length;fi++){
        var entry=candidates?list[fi]:null;
        var f=entry?entry.f:list[fi];
        if(!f||!f.geometry)continue;
        var g=f.geometry;
        var pointX,pointY;
        if(g.type==='Point'){
          if(entry&&entry.pt){pointX=entry.x*worldN;pointY=entry.y*worldN;}
          else{var wpt=worldPtFor(g.coordinates,worldN);pointX=wpt[0];pointY=wpt[1];}
          var pdx=pointX-centerW.x,pdy=pointY-centerW.y;
          if(hasBearing){pointX=pdx*bco-pdy*bsi+halfW;pointY=pdx*bsi+pdy*bco+halfH;}
          else{pointX=pdx+halfW;pointY=pdy+halfH;}
          if(pointX<minVX-50||pointY<minVY-50||pointX>maxVX+50||pointY>maxVY+50)continue;
          overlayPoints++;
        }
        if(l.filter&&!expr(l.filter,f.properties||{},zoom,0))continue;
        var props=f.properties||{},color=expr(p['line-color']||p['circle-color']||p['text-color'],props,zoom,0)||'#2563eb';
        if(g.type==='LineString'&&l.type==='line'){
          var routeLineStart=performance.now();
          var routeLine=cachedRoutePath(g.coordinates,worldN);
          var lineW=Number(p['line-width'])||4;
          var dashSpec=p['line-dasharray'];
          var lineDash=Array.isArray(dashSpec);
          var dashPx=null;
          if(lineDash){
            // MapLibre dash lengths are multiples of the line width.
            dashPx=[];
            for(var dpi=0;dpi<dashSpec.length;dpi++)dashPx.push(Math.max(0.01,Number(dashSpec[dpi])*lineW));
          }
          var lineOpacity=p['line-opacity']===undefined?1:p['line-opacity'];
          if(routeLine){
            // Map route-local vertices to the visible Canvas buffer in a single
            // affine transform; the Path2D itself survives camera pans.
            var rpOx=routeLine.ox-centerW.x,rpOy=routeLine.oy-centerW.y;
            ctx.save();
            ctx.setTransform(dpr*bco,dpr*bsi,-dpr*bsi,dpr*bco,
              dpr*(margin+halfW+rpOx*bco-rpOy*bsi),
              dpr*(margin+halfH+rpOx*bsi+rpOy*bco));
            ctx.strokeStyle=color;ctx.lineWidth=lineW;ctx.lineJoin='round';ctx.lineCap='round';
            if(lineDash)ctx.setLineDash(dashPx);
            if(lineOpacity!==1)ctx.globalAlpha=lineOpacity;
            ctx.stroke(routeLine.path);
            if(lineDash)ctx.setLineDash([]);
            if(lineOpacity!==1)ctx.globalAlpha=1;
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
            if(lineDash)ctx.setLineDash(dashPx);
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
                  var crispL=self._getCrispIcon(iconId,expr(p['icon-color'],props,zoom,0)||'#000');
                  if(crispL)ctx.drawImage(crispL,-sw/2,-sh/2,sw,sh);
                  else ctx.drawImage(self.spriteImage,spriteL.x,spriteL.y,spriteL.width,spriteL.height,-sw/2,-sh/2,sw,sh);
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
          var q={x:pointX,y:pointY};
          if(q.x>=-50&&q.y>=-50&&q.x<=w+50&&q.y<=h+50)self.hits.push({layer:l.id,point:toScreenPoint(q.x,q.y),feature:f});
          if(l.type==='circle'){
            var radius=Number(p['circle-radius'])||5;ctx.beginPath();ctx.arc(q.x,q.y,radius,0,Math.PI*2);ctx.fillStyle=color;ctx.fill();
            if(p['circle-stroke-width']){ctx.strokeStyle=expr(p['circle-stroke-color'],props,zoom,0)||'#fff';ctx.lineWidth=p['circle-stroke-width'];ctx.stroke();}
          }else{
            var icon=expr(layout['icon-image'],props,zoom,0), imageP=self.images[icon], spriteP=spriteIndex&&spriteIndex[icon];
            if(spriteP&&spriteReady){
              var ratio=spriteP.pixelRatio||1,sz=Number(expr(layout['icon-size'],props,zoom,0))||1;
              var iwp=spriteP.width/ratio*sz,ihp=spriteP.height/ratio*sz;
              var crispP=self._getCrispIcon(icon,expr(p['icon-color'],props,zoom,0)||'#000');
              if(crispP)ctx.drawImage(crispP,q.x-iwp/2,q.y-ihp/2,iwp,ihp);
              else ctx.drawImage(self.spriteImage,spriteP.x,spriteP.y,spriteP.width,spriteP.height,q.x-iwp/2,q.y-ihp/2,iwp,ihp);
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
              var labelStr=String(label),labelLower=labelStr.trim().toLowerCase();
              var duplicatePlaceLabel=l.id==='places-labels'&&(
                isOverlappingPlaceLabel(labelLower,labelStr,q.x,q.y,l.id)||isOverlappingOfflinePlaceLabel(q.x,q.y)
              );
              var traceT=getTraceTarget(labelLower);
              if(traceT)traceNamedPlaceLabel(traceT,labelStr,l.id,q.x,q.y,duplicatePlaceLabel?'suppressed':'drawn',props,layout['text-field']);
              if(!duplicatePlaceLabel){
                var pointTextSize=Number(expr(layout['text-size'],props,zoom,0))||11;
                var lbl=gesturing
                  ?self._cachedLabelSprite(labelStr,pointTextSize,color,'rgba(0,0,0,0)',0,dpr)
                  :self._getLabelSprite(labelStr,pointTextSize,color,'rgba(0,0,0,0)',0,dpr);
                // Anchor the text baseline 5px above the point.
                if(lbl)ctx.drawImage(lbl.canvas,q.x,lbl.anchorY>0?q.y-5-lbl.anchorY:q.y-5,lbl.w,lbl.h);
              }
            }
          }
        }
      }
    }
  }
}
    var pOverlays=performance.now();
    function markerProj(pt){
      var pf=projWorld(worldPtFor(pt,worldN));
      if(!tilt)return pf;
      var f=tiltForward(tilt,pf.x-fw/2,pf.y-fh/2);
      return {x:realW/2+f.x,y:realH/2+f.y};
    }
    if(tilt){
      this.w=realW;this.h=realH;this._vw=realVW;this._vh=realVH;
      this._paintTilt(viewCtx,tilt,realW,realH,margin,(this.dpr||1),fw,fh);
    }
    for(var mi=0;mi<this.markers.length;mi++)this.markers[mi].update(markerProj);
    // A partially refined bitmap frame is still a coherent compositor surface.
    // Keep it pannable; schedule the remaining tile work only after interaction.
    this._glide.valid=!this._pinching&&!tilt;
    this._glide.zoom=zoom;this._glide.bearing=bearing;this._glide.styleVersion=this._styleVersion;
    this._glide.centerX=centerW.x;this._glide.centerY=centerW.y;this._glide.margin=margin;
    this._glide.dx=0;this._glide.dy=0;
    this._drawn={zoom:zoom,center:{lng:this.center.lng,lat:this.center.lat}};
    this._placeLabelDuplicateReportCount=duplicateReportCount;
    this._khalifaTraceCount=khalifaTraceCount;
    this._viewKeys=viewKeys;
    this._startFetches();
    var selfQ=this;
    wanted.forEach(function(q){var p=q.key.slice(1).split('/');q.dist=selfQ._tileDistance(+p[0],+p[1],+p[2]);});
    wanted.sort(function(a,b){return a.dist-b.dist;});
    this._queue=wanted;
    if(wanted.length)this._pumpTiles();
    if(heldSharpen){
      var selfH=this;
      clearTimeout(this._holdTimer);
      this._holdTimer=setTimeout(function(){selfH.render('sharpen-after-touch');},SHARPEN_AFTER_TOUCH_MS);
    }
    if(needsRefinement){
      if(this._interacting||this._inertia||this._pinching){
        this._tilesPendingRedraw=true;
      } else {
        // One raster task per animation frame: yield to input/compositor between tiles.
        this.render('sharpen-tiles');
      }
    }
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
      perfSpan('draw',pStart,pEnd);
      if(total>SLOW_DRAW_MS){
        perfLog('SLOWDRAW total='+ms(total)+'ms WORST='+top+' why='+Object.keys(this._pWhy).join('+')+' mode='+this._pMode+' zoom='+zoom.toFixed(2)+
          ' tiles='+tiles.length+' missing='+pMissing+' built='+this._pBuilds+' markers='+this.markers.length+' points='+overlayPoints+' | '+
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
    this.anchor=o.anchor||'center';this._lx=NaN;this._ly=NaN;this._la='';this._lb=NaN;this._baseX=NaN;this._baseY=NaN;
  }
  Marker.prototype.setLngLat=function(p){this.pos=ll(p);this.update();return this;};
  Marker.prototype.getLngLat=function(){return this.pos;};
  Marker.prototype.addTo=function(m){this.map=m;m.markers.push(this);m.el.appendChild(this.el);this.update();return this;};
  Marker.prototype.update=function(projFn){
    if(!this.map||!this.pos)return;
    var p=projFn?projFn(this.pos):this.map.project(this.pos);
    var x=Math.round(p.x*10)/10,y=Math.round(p.y*10)/10,bearing=this.map.getBearing();
    if(projFn){this._baseX=x;this._baseY=y;}
    if(this._lx===x&&this._ly===y&&this._la===this.anchor&&this._lb===bearing)return;
    this._lx=x;this._ly=y;this._la=this.anchor;this._lb=bearing;
    var ty=this.anchor==='bottom'?'-100%':'-50%';
    this.el.style.transform=markerTransform(this,x,y,ty);
    if(this.popup&&this.popup.node)this.popup.node.style.transform='translate3d('+x+'px,'+y+'px,0) translate(-50%,-110%)';
  };
  Marker.prototype.shiftBy=function(dx,dy){
    if(!this.map||!this.pos||isNaN(this._baseX)||isNaN(this._baseY))return;
    var x=this._baseX+dx,y=this._baseY+dy,bearing=this.map.getBearing();
    if(this._lx===x&&this._ly===y&&this._la===this.anchor&&this._lb===bearing)return;
    this._lx=x;this._ly=y;this._la=this.anchor;this._lb=bearing;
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