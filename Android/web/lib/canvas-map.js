// Offline 2D renderer for the bundled vector PMTiles archive.
(function () {
  'use strict';
  var MAX_LAT = 85.05112878;
  var DEG_TO_RAD = Math.PI / 180;
  var RAD_TO_DEG = 180 / Math.PI;
  var MAX_DECODED_TILES = 160;
  var MAX_TILE_BITMAPS = 40;
  var MAX_TILE_BITMAP_PX = 512;
  var MAX_STALE_REBUILDS_PER_FRAME = 2;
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
  Reader.prototype.bytes=function() { var n=this.v(), p=this.p; this.p+=n; if(this.p>this.b.length) throw Error('Truncated tile'); return this.b.slice(p,this.p); };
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
      raw.forEach(function(b) {
        var q=new Reader(b), tags=[], geom=[], type=0;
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
      });
      layers[name]=features;
    }
    return layers;
  }
  function expr(v,p,z,type) {
    if(!Array.isArray(v)) {
      if(v&&v.stops) { var out=v.stops[0][1]; for(var si=0;si<v.stops.length;si++){if(z>=v.stops[si][0]) out=v.stops[si][1];} return out; }
      return v;
    }
    var op=v[0], a=v.slice(1), E=function(x){return expr(x,p,z,type);};
    if(op==='get') return p[a[0]];
    if(op==='has') return Object.prototype.hasOwnProperty.call(p,a[0]);
    if(op==='!has') return !Object.prototype.hasOwnProperty.call(p,a[0]);
    if(op==='literal') return a[0];
    if(op==='concat') return a.map(function(x){var val=E(x);return val===undefined||val===null?'':String(val);}).join('');
    if(op==='zoom') return z;
    if(op==='\u0024type'||op==='geometry-type') return ['','Point','LineString','Polygon'][type];
    if(op==='coalesce') { for(var i=0;i<a.length;i++){var x=E(a[i]);if(x!==null&&x!==undefined&&x!=='') return x;} return ''; }
    if(op==='all') return a.every(E); if(op==='any') return a.some(E); if(op==='!') return !E(a[0]);
    if(op==='match') {var mx=E(a[0]);for(var mi=1;mi<a.length-1;mi+=2) if(Array.isArray(a[mi])?a[mi].indexOf(mx)>=0:a[mi]===mx) return E(a[mi+1]); return E(a[a.length-1]);}
    if(op==='case') {for(var ci=0;ci<a.length-1;ci+=2) if(E(a[ci])) return E(a[ci+1]);return E(a[a.length-1]);}
    if(op==='step') {var sx=Number(E(a[0])),sout=E(a[1]);for(var ti=2;ti+1<a.length;ti+=2) if(sx>=a[ti]) sout=E(a[ti+1]);return sout;}
    if(op==='interpolate') {var ix=Number(E(a[1])); for(var ii=2;ii+1<a.length;ii+=2){if(ix<=a[ii]) {if(ii===2)return E(a[ii+1]);var lo=a[ii-2],hi=a[ii],u=E(a[ii-1]),v2=E(a[ii+1]);return typeof u==='number'&&typeof v2==='number'?u+(v2-u)*(ix-lo)/(hi-lo):u;}}return E(a[a.length-1]);}
    var vx=Array.isArray(a[0])?E(a[0]):(typeof a[0]==='string'?p[a[0]]:a[0]), vy=E(a[1]);
    if(op==='==') return vx===vy; if(op==='!=') return vx!==vy;
    if(op==='>') return vx>vy; if(op==='>=') return vx>=vy; if(op==='<') return vx<vy; if(op==='<=') return vx<=vy;
    if(op==='in'||op==='!in') {
      var found=a.slice(1).some(function(vv){var q=E(vv);return Array.isArray(q)?q.indexOf(vx)>=0:q===vx;});
      return op==='in'?found:!found;
    }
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
    this.hits=[]; this.ready=false;
    this._styleVersion=1; this._clamped=false; this._interacting=false; this._pinching=false;
    this.el.innerHTML=''; this.el.style.touchAction='none';
    this.canvas=document.createElement('canvas'); this.canvas.style.cssText='position:absolute;left:0;top:0;width:100%;height:100%;touch-action:none';
    this.el.appendChild(this.canvas);
    try { this.ctx=this.canvas.getContext('2d',{alpha:false})||this.canvas.getContext('2d'); }
    catch(e) { this.ctx=this.canvas.getContext('2d'); }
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
  CanvasMap.prototype.addSource=function(id,src){var obj=Object.assign({},src);obj.setData=function(d){obj.data=d;selfRender();return obj;};var self=this;function selfRender(){self.render();}this.sources[id]=obj;return this;};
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
  CanvasMap.prototype.getCanvas=function(){return this.canvas;};
  CanvasMap.prototype.getCenter=function(){return this.center;};
  CanvasMap.prototype.getZoom=function(){return this.zoom;};
  CanvasMap.prototype.getBearing=function(){return this.bearing;};
  CanvasMap.prototype.project=function(p){var a=world(p,this.zoom),c=world(this.center,this.zoom),dx=a.x-c.x,dy=a.y-c.y,r=-this.bearing*DEG_TO_RAD,co=Math.cos(r),si=Math.sin(r);return {x:dx*co-dy*si+this.w/2,y:dx*si+dy*co+this.h/2};};
  CanvasMap.prototype.unproject=function(p){var c=world(this.center,this.zoom),dx=p.x-this.w/2,dy=p.y-this.h/2,r=this.bearing*DEG_TO_RAD,co=Math.cos(r),si=Math.sin(r);return unworld({x:c.x+dx*co-dy*si,y:c.y+dx*si+dy*co},this.zoom);};
  CanvasMap.prototype.getBounds=function(){return new Bounds(this.unproject({x:0,y:0}),this.unproject({x:this.w,y:this.h}));};
  CanvasMap.prototype.jumpTo=CanvasMap.prototype.easeTo=CanvasMap.prototype.flyTo=function(o) {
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
    this.w=w;this.h=h;this.canvas.width=Math.round(w*d);this.canvas.height=Math.round(h*d);this.dpr=d;
    this._clamped=false;this.clamp();this.render();return this;
  };
  CanvasMap.prototype.bindInput=function(){
    var self=this,pts={},drag=null,rect=null,moved=false,pinch=0,pinchAngle=0;
    function point(e){return {x:e.clientX-(rect?rect.left:0),y:e.clientY-(rect?rect.top:0)};}
    function distance(){var a=Object.keys(pts);if(a.length<2)return 0;var p=pts[a[0]],q=pts[a[1]];return Math.hypot(p.x-q.x,p.y-q.y);}
    function angle(){var a=Object.keys(pts);if(a.length<2)return 0;var p=pts[a[0]],q=pts[a[1]];return Math.atan2(q.y-p.y,q.x-p.x);}
    this.canvas.addEventListener('pointerdown',function(e){
      rect=self.canvas.getBoundingClientRect();
      var p=point(e);pts[e.pointerId]=p;
      try{self.canvas.setPointerCapture(e.pointerId);}catch(err){}
      drag={p:p,c:world(self.center,self.zoom)};
      moved=false;pinch=distance();pinchAngle=angle();
      self._interacting=true;self._pinching=pinch>0;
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
        self._pinching=true;self._clamped=false;self.render();return;
      }
      if(!drag)return;
      var dx=p.x-drag.p.x,dy=p.y-drag.p.y;
      if(!moved&&(dx*dx+dy*dy)>16){moved=true;self.fire('dragstart',{});}
      if(moved){
        var rr=self.bearing*DEG_TO_RAD,co=Math.cos(rr),si=Math.sin(rr);
        var wx=dx*co-dy*si,wy=dx*si+dy*co;
        self.center=unworld({x:drag.c.x-wx,y:drag.c.y-wy},self.zoom);
        self._clamped=false;self.render();
      }
    });
    function end(e){
      if(!pts[e.pointerId])return;
      var p=point(e);delete pts[e.pointerId];
      var remaining=Object.keys(pts).length;
      if(remaining===0){
        var wasPinching=self._pinching;
        self._interacting=false;self._pinching=false;
        if(!moved&&e.type==='pointerup')self.fire('click',{point:p,lngLat:self.unproject(p),originalEvent:e});
        else {
          if(wasPinching)self.render();
          self.fire('moveend',{});self.fire('zoomend',{});
        }
        drag=null;pinch=0;rect=null;
      } else {
        pinch=distance();pinchAngle=angle();
        if(pinch===0){self._pinching=false;var remKey=Object.keys(pts)[0];drag={p:pts[remKey],c:world(self.center,self.zoom)};}
      }
    }
    this.canvas.addEventListener('pointerup',end);this.canvas.addEventListener('pointercancel',end);
    this.canvas.addEventListener('wheel',function(e){e.preventDefault();self.jumpTo({zoom:self.zoom+(e.deltaY<0?1:-1)});},{passive:false});
    window.addEventListener('resize',function(){self.resize();});
  };
  CanvasMap.prototype.render=function(){var self=this;if(this.frame)return;this.frame=requestAnimationFrame(function(){self.frame=0;self.draw();});};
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
      this.archive.getZxy(z,x,y).then(function(t){
        if(!t){self.cache[key]=false;return;}
        self.cache[key]=decodeTile(t.data);
        self._touchLRU(self.tileOrder,key);
        self.render();
        while(self.tileOrder.length>MAX_DECODED_TILES){
          var oldKey=self.tileOrder.shift();
          delete self.cache[oldKey];
          delete self.pending[oldKey];
          if(self.tileBitmaps[oldKey]){
            delete self.tileBitmaps[oldKey];
            var bi=self.tileBitmapOrder.indexOf(oldKey);
            if(bi>=0)self.tileBitmapOrder.splice(bi,1);
          }
        }
      }).catch(function(e){console.warn('[Atlas Canvas] '+e.message);});
    }
    return null;
  };
  CanvasMap.prototype._buildTileBitmap=function(key,data,z,zoomKey,size,reuseEntry){
    this._syncLayerLists();
    var bmScale=Math.min(this.dpr||1,MAX_TILE_BITMAP_PX/Math.max(256,size));
    var bmW=Math.max(1,Math.round(size*bmScale));
    var bmCanvas=(reuseEntry&&reuseEntry.canvas)||document.createElement('canvas');
    if(bmCanvas.width!==bmW||bmCanvas.height!==bmW){bmCanvas.width=bmW;bmCanvas.height=bmW;}
    var bctx=bmCanvas.getContext('2d');
    bctx.setTransform(bmW/size,0,0,bmW/size,0,0);
    bctx.clearRect(0,0,size,size);
    var geomLayers=this._omtGeomLayers,symLayers=this._omtSymLayers;
    var i,j,l,fs,f,p,color,shape,opacity,lineWidth,dash,hadDash;
    for(i=0;i<geomLayers.length;i++){
      l=geomLayers[i];
      if(!this.layerVisibleAt(l,zoomKey))continue;
      fs=data[l['source-layer']];
      if(!fs||!fs.length)continue;
      p=l.paint||{};
      for(j=0;j<fs.length;j++){
        f=fs[j];
        if((l.type==='fill'&&f.type!==3)||(l.type==='line'&&f.type===1)||(l.type==='circle'&&f.type!==1))continue;
        if(!cachedFilterMatch(f,l,z))continue;
        color=expr(p[l.type+'-color'],f.properties,zoomKey,f.type);
        if(!color)continue;
        opacity=expr(p[l.type+'-opacity'],f.properties,zoomKey,f.type);
        if(opacity===0)continue;
        if(l.type==='fill'||l.type==='line'||l.type==='circle'){
          shape=l.type==='circle'?null:cachedMvtPath(f,size,l.type==='fill');
          if(!shape){
            bctx.beginPath();
            var invExt=size/f.extent;
            for(var pi=0;pi<f.paths.length;pi++){
              var path=f.paths[pi];
              for(var ki=0;ki<path.length;ki++){
                var pt=path[ki],px=pt[0]*invExt,py=pt[1]*invExt;
                if(l.type==='circle'){bctx.moveTo(px+2,py);bctx.arc(px,py,2,0,Math.PI*2);}
                else if(!ki)bctx.moveTo(px,py);
                else bctx.lineTo(px,py);
              }
              if(l.type==='fill')bctx.closePath();
            }
          }
          if(opacity!==undefined&&opacity!==1)bctx.globalAlpha=opacity;
          if(l.type==='line'){
            lineWidth=Number(expr(p['line-width'],f.properties,zoomKey,f.type))||1;
            if(l['source-layer']==='streets'&&(l.id==='streets-residential'||l.id==='streets-unclassified'||l.id==='streets-pedestrian'))lineWidth=Math.max(1,lineWidth);
            bctx.strokeStyle=color;bctx.lineWidth=lineWidth;bctx.lineJoin='round';bctx.lineCap='round';
            dash=p['line-dasharray'];
            if(dash&&dash.stops)dash=expr(dash,f.properties,zoomKey,f.type);
            hadDash=Array.isArray(dash);
            if(hadDash)bctx.setLineDash(dash.map(function(v){return Number(v)*lineWidth;}));
            if(shape)bctx.stroke(shape);else bctx.stroke();
            if(hadDash)bctx.setLineDash([]);
          } else {
            bctx.fillStyle=color;
            if(shape)bctx.fill(shape,'evenodd');else bctx.fill('evenodd');
          }
          if(opacity!==undefined&&opacity!==1)bctx.globalAlpha=1;
        }
      }
    }
    var symbols=[];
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
        symbols.push({
          layerId:l.id,
          normX:spt[0]/f.extent,
          normY:spt[1]/f.extent,
          text:hasText?text:'',
          textLower:textLower,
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
    var entry={canvas:bmCanvas,styleVersion:this._styleVersion,zoomKey:zoomKey,size:size,symbols:symbols};
    this.tileBitmaps[key]=entry;
    this._touchLRU(this.tileBitmapOrder,key);
    while(this.tileBitmapOrder.length>MAX_TILE_BITMAPS){
      var evictKey=this.tileBitmapOrder.shift();
      delete this.tileBitmaps[evictKey];
    }
    return entry;
  };
  CanvasMap.prototype.draw=function(){
    var ctx=this.ctx;if(!ctx||!this.w||!this.h)return;
    // Reapply the geographic cap only when center/zoom/resize invalidated it.
    if(!this._clamped)this.clamp();
    this._syncLayerLists();
    this.hits=[];
    var self=this,w=this.w,h=this.h,halfW=w/2,halfH=h/2;
    var zoom=this.zoom,worldN=512*Math.pow(2,zoom);
    var centerW=worldWithN(this.center,worldN);
    var bearing=this.bearing,hasBearing=bearing!==0;
    var br=-bearing*DEG_TO_RAD,bco=hasBearing?Math.cos(br):1,bsi=hasBearing?Math.sin(br):0;
    function projFast(pt){
      var a=worldWithN(pt,worldN),dx=a.x-centerW.x,dy=a.y-centerW.y;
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
            var offlinePoint=projFast(offlineCoord),offlineGX=Math.floor(offlinePoint.x/offlinePlaceCell),offlineGY=Math.floor(offlinePoint.y/offlinePlaceCell);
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
      if(!target||khalifaTraceCount>=50)return;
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
    function isOverlappingPlaceLabel(nameLower,rawText,x,y,layerId){
      if(!nameLower)return false;
      var radius=Math.min(160,Math.max(24,nameLower.length*8)),radiusSq=radius*radius;
      var gx=Math.floor(x/placeLabelCell),gy=Math.floor(y/placeLabelCell),key=nameLower+'|',reach=Math.ceil(radius/placeLabelCell);
      for(var ox=-reach;ox<=reach;ox++)for(var oy=-reach;oy<=reach;oy++){
        var nearby=placeLabelPositions[key+(gx+ox)+'|'+(gy+oy)];
        if(nearby)for(var i=0;i<nearby.length;i++){
          var dx=nearby[i].x-x,dy=nearby[i].y-y;
          var distSq=dx*dx+dy*dy;
          if(distSq<radiusSq){
            var reportKey=nameLower+'|'+nearby[i].layer+'|'+layerId;
            if(!duplicateReports[reportKey]&&duplicateReportCount<40){
              duplicateReports[reportKey]=true;duplicateReportCount++;
              console.warn('[Atlas Canvas] overlapping place label skipped '+JSON.stringify({name:rawText,firstLayer:nearby[i].layer,duplicateLayer:layerId,distancePx:Math.round(Math.sqrt(distSq)),screen:[Math.round(x),Math.round(y)]}));
            }
            return true;
          }
        }
      }
      (placeLabelPositions[key+gx+'|'+gy]||(placeLabelPositions[key+gx+'|'+gy]=[])).push({x:x,y:y,layer:layerId});
      return false;
    }

    ctx.setTransform(this.dpr,0,0,this.dpr,0,0);
    ctx.fillStyle=this._bgColor;
    ctx.fillRect(0,0,w,h);

    var z=Math.min(14,Math.floor(zoom)+1),scale=Math.pow(2,zoom+1-z);
    var zoomKey=Math.round(zoom*4)/4;
    var cx=centerW.x/scale,cy=centerW.y/scale;
    var left=cx-halfW/scale,top=cy-halfH/scale,size=256*scale;
    var tiles=[],tileCount=Math.pow(2,z),staleRebuilds=0,needsRefinement=false;
    var xStart=Math.floor(left/256),xEnd=Math.floor((left+w/scale)/256);
    var yStart=Math.floor(top/256),yEnd=Math.floor((top+h/scale)/256);
    for(var tx=xStart;tx<=xEnd;tx++)
      for(var ty=yStart;ty<=yEnd;ty++){
        if(tx<0||ty<0||tx>=tileCount||ty>=tileCount)continue;
        var key='v'+z+'/'+tx+'/'+ty;
        var tile=this.tile(z,tx,ty);
        if(!tile)continue;
        var bm=this.tileBitmaps[key];
        var stale=!bm||bm.styleVersion!==this._styleVersion||bm.zoomKey!==zoomKey;
        if(!bm||bm.styleVersion!==this._styleVersion){
          bm=this._buildTileBitmap(key,tile,z,zoomKey,size,bm);
        } else if(stale){
          if(!this._pinching&&staleRebuilds<MAX_STALE_REBUILDS_PER_FRAME){
            bm=this._buildTileBitmap(key,tile,z,zoomKey,size,bm);
            staleRebuilds++;
          } else {
            needsRefinement=true;
          }
        } else {
          this._touchLRU(this.tileBitmapOrder,key);
        }
        tiles.push({bm:bm,x:(tx*256-left)*scale,y:(ty*256-top)*scale});
      }

    if(hasBearing){ctx.save();ctx.translate(halfW,halfH);ctx.rotate(br);ctx.translate(-halfW,-halfH);}

    // 1. Blit cached vector tile bitmaps (fast single drawImage per tile).
    var ti,tEntry;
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

    // 2. Draw cached tile symbols/labels (no expression evaluation during pan).
    var spriteReady=this.spriteImage&&this.spriteImage.complete&&this.spriteImage.naturalWidth;
    var spriteIndex=this.spriteIndex;
    var lastFont='',lastFill='',lastStroke='',lastLW=-1;
    ctx.textAlign='center';
    for(ti=0;ti<tiles.length;ti++){
      tEntry=tiles[ti];
      var syms=tEntry.bm.symbols;
      if(!syms||!syms.length)continue;
      var txBase=tEntry.x,tyBase=tEntry.y;
      for(var si=0;si<syms.length;si++){
        var sym=syms[si];
        var sx=sym.normX*size,sy=sym.normY*size;
        var drawX=txBase+sx,drawY=tyBase+sy;
        var screenX,screenY;
        if(!hasBearing){screenX=drawX;screenY=drawY;}
        else{var mx=drawX-halfW,my=drawY-halfH;screenX=mx*bco-my*bsi+halfW;screenY=mx*bsi+my*bco+halfH;}
        if(screenX<-120||screenY<-60||screenX>w+120||screenY>h+60)continue;
        if(sym.text&&!sym.isLine){
          if(!sym.isOfflineLayer&&isNearOfflinePlace(screenX,screenY)){
            if(sym.traceTarget)traceNamedPlaceLabel(sym.traceTarget,sym.text,sym.layerId,screenX,screenY,'suppressed-by-offline-place-label',sym.props,sym.textField);
            continue;
          }
          var duplicate=isOverlappingPlaceLabel(sym.textLower,sym.text,screenX,screenY,sym.layerId);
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
          var fontStr=sym.textSize+'px sans-serif';
          if(lastFont!==fontStr){ctx.font=fontStr;lastFont=fontStr;}
          if(lastStroke!==sym.haloColor){ctx.strokeStyle=sym.haloColor;lastStroke=sym.haloColor;}
          if(lastLW!==sym.haloWidth){ctx.lineWidth=sym.haloWidth;lastLW=sym.haloWidth;}
          ctx.strokeText(sym.text,drawX,drawY);
          if(lastFill!==sym.textColor){ctx.fillStyle=sym.textColor;lastFill=sym.textColor;}
          ctx.fillText(sym.text,drawX,drawY);
        }
      }
    }
    if(hasBearing)ctx.restore();

    // 3. Draw GeoJSON overlays (routes, arrows, dynamic markers/labels).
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
          ctx.beginPath();
          for(var li=0;li<g.coordinates.length;li++){
            var lq=projFast(g.coordinates[li]);
            if(li)ctx.lineTo(lq.x,lq.y);else ctx.moveTo(lq.x,lq.y);
          }
          ctx.strokeStyle=color;ctx.lineWidth=Number(p['line-width'])||4;ctx.lineJoin='round';ctx.lineCap='round';
          var hasLineDash=!!p['line-dasharray'];
          if(hasLineDash)ctx.setLineDash([4,5]);
          var lOp=p['line-opacity']===undefined?1:p['line-opacity'];
          if(lOp!==1)ctx.globalAlpha=lOp;
          ctx.stroke();
          if(hasLineDash)ctx.setLineDash([]);
          if(lOp!==1)ctx.globalAlpha=1;
        }
        // Canvas fallback support for MapLibre's symbol-placement: line. Route
        // arrows follow the projected path and keep the direction of travel.
        if((g.type==='LineString'||g.type==='MultiLineString')&&l.type==='symbol'&&layout['symbol-placement']==='line'){
          var paths=g.type==='LineString'?[g.coordinates]:g.coordinates;
          var iconId=expr(layout['icon-image'],props,zoom,0), image=self.images[iconId], spriteL=spriteIndex&&spriteIndex[iconId];
          var textValue=expr(layout['text-field'],props,zoom,0), textSizeL=Number(expr(layout['text-size'],props,zoom,0))||16;
          var iconSizeL=Number(expr(layout['icon-size'],props,zoom,0))||1;
          var spacing=Number(expr(layout['symbol-spacing'],props,zoom,0))||180;
          for(var pi2=0;pi2<paths.length;pi2++){
            var coords=paths[pi2];
            if(!coords||coords.length<2)continue;
            var total=0,next=spacing*0.5,prevPt=projFast(coords[0]);
            for(var sci=1;sci<coords.length;sci++){
              var curPt=projFast(coords[sci]);
              var sdx=curPt.x-prevPt.x,sdy=curPt.y-prevPt.y,len=Math.sqrt(sdx*sdx+sdy*sdy);
              if(len){
                var angle=Math.atan2(sdy,sdx),invLen=1/len;
                while(next<=total+len){
                  var travelled=next-total;
                  var ax=prevPt.x+sdx*(travelled*invLen),ay=prevPt.y+sdy*(travelled*invLen);
                  if(ax>=-30&&ay>=-30&&ax<=w+30&&ay<=h+30){
                    ctx.save();ctx.translate(ax,ay);ctx.rotate(angle);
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
                      // Dynamic MapLibre images (trip-arrow-<color>) are not
                      // emitted by CanvasMap's styleimagemissing event, so draw
                      // a compact white arrow with the route's own colour.
                      var edge=props.color||color;
                      ctx.beginPath();ctx.moveTo(9,0);ctx.lineTo(-6,-6);ctx.lineTo(-3,0);ctx.lineTo(-6,6);ctx.closePath();
                      ctx.fillStyle='#fff';ctx.strokeStyle=edge;ctx.lineWidth=2.2;ctx.lineJoin='round';ctx.fill();ctx.stroke();
                    }
                    ctx.restore();
                  }
                  next+=spacing;
                }
                total+=len;
              }
              prevPt=curPt;
            }
          }
        }
        if(g.type==='Point'&&(l.type==='circle'||l.type==='symbol')){
          var q=projFast(g.coordinates);
          if(q.x<-50||q.y<-50||q.x>w+50||q.y>h+50)continue;
          self.hits.push({layer:l.id,point:q,feature:f});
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
    for(var mi=0;mi<this.markers.length;mi++)this.markers[mi].update(projFast);
    this._placeLabelDuplicateReportCount=duplicateReportCount;
    this._khalifaTraceCount=khalifaTraceCount;
    if(needsRefinement&&!this._pinching)this.render();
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
  function Marker(o){
    o=o||{};this.el=o.element||document.createElement('div');
    if(!o.element){this.el.style.cssText='width:20px;height:20px;border:2px solid white;border-radius:50%;background:'+(o.color||'#e33');}
    this.el.style.position='absolute';this.el.style.left='0px';this.el.style.top='0px';
    this.el.style.zIndex=3;this.el.style.willChange='transform';
    this.anchor=o.anchor||'center';this._lx=NaN;this._ly=NaN;this._la='';
  }
  Marker.prototype.setLngLat=function(p){this.pos=ll(p);this.update();return this;};
  Marker.prototype.getLngLat=function(){return this.pos;};
  Marker.prototype.addTo=function(m){this.map=m;m.markers.push(this);m.el.appendChild(this.el);this.update();return this;};
  Marker.prototype.update=function(projFn){
    if(!this.map||!this.pos)return;
    var p=projFn?projFn(this.pos):this.map.project(this.pos);
    var x=Math.round(p.x*10)/10,y=Math.round(p.y*10)/10;
    if(this._lx===x&&this._ly===y&&this._la===this.anchor)return;
    this._lx=x;this._ly=y;this._la=this.anchor;
    var ty=this.anchor==='bottom'?'-100%':'-50%';
    this.el.style.transform='translate3d('+x+'px,'+y+'px,0) translate(-50%,'+ty+')';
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
