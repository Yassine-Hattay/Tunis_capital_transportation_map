// Offline 2D renderer for the bundled vector PMTiles archive.
(function () {
  'use strict';
  var MAX_LAT = 85.05112878;
  function ll(p) { return Array.isArray(p) ? {lng:p[0],lat:p[1]} : p; }
  function world(p,z) {
    p=ll(p); var n=512*Math.pow(2,z), lat=Math.max(-MAX_LAT,Math.min(MAX_LAT,p.lat))*Math.PI/180;
    return {x:(p.lng+180)/360*n,y:(1-Math.log(Math.tan(lat)+1/Math.cos(lat))/Math.PI)/2*n};
  }
  function unworld(p,z) {
    var n=512*Math.pow(2,z);
    return {lng:p.x/n*360-180,lat:Math.atan(Math.sinh(Math.PI*(1-2*p.y/n)))*180/Math.PI};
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
      if(v&&v.stops) { var out=v.stops[0][1]; v.stops.forEach(function(s){if(z>=s[0]) out=s[1];}); return out; }
      return v;
    }
    var op=v[0], a=v.slice(1), E=function(x){return expr(x,p,z,type);};
    if(op==='get') return p[a[0]];
    if(op==='has') return Object.prototype.hasOwnProperty.call(p,a[0]);
    if(op==='!has') return !Object.prototype.hasOwnProperty.call(p,a[0]);
    if(op==='literal') return a[0];
    if(op==='concat') return a.map(function(x){var v=E(x);return v===undefined||v===null?'':String(v);}).join('');
    if(op==='zoom') return z;
    if(op==='\u0024type'||op==='geometry-type') return ['','Point','LineString','Polygon'][type];
    if(op==='coalesce') { for(var i=0;i<a.length;i++){var x=E(a[i]);if(x!==null&&x!==undefined&&x!=='') return x;} return ''; }
    if(op==='all') return a.every(E); if(op==='any') return a.some(E); if(op==='!') return !E(a[0]);
    if(op==='match') {var x=E(a[0]);for(var i=1;i<a.length-1;i+=2) if(Array.isArray(a[i])?a[i].indexOf(x)>=0:a[i]===x) return E(a[i+1]); return E(a[a.length-1]);}
    if(op==='case') {for(var i=0;i<a.length-1;i+=2) if(E(a[i])) return E(a[i+1]);return E(a[a.length-1]);}
    if(op==='step') {var x=Number(E(a[0])),out=E(a[1]);for(var i=2;i+1<a.length;i+=2) if(x>=a[i]) out=E(a[i+1]);return out;}
    if(op==='interpolate') {var x=Number(E(a[1])); for(var i=2;i+1<a.length;i+=2){if(x<=a[i]) {if(i===2)return E(a[i+1]);var lo=a[i-2],hi=a[i],u=E(a[i-1]),v2=E(a[i+1]);return typeof u==='number'&&typeof v2==='number'?u+(v2-u)*(x-lo)/(hi-lo):u;}}return E(a[a.length-1]);}
    var x=Array.isArray(a[0])?E(a[0]):(typeof a[0]==='string'?p[a[0]]:a[0]), y=E(a[1]);
    if(op==='==') return x===y; if(op==='!=') return x!==y;
    if(op==='>') return x>y; if(op==='>=') return x>=y; if(op==='<') return x<y; if(op==='<=') return x<=y;
    if(op==='in'||op==='!in') {
      var found=a.slice(1).some(function(v){var q=E(v);return Array.isArray(q)?q.indexOf(x)>=0:q===x;});
      return op==='in'?found:!found;
    }
    return undefined;
  }
  // Cache tile-local vector paths so panning at the same zoom does not rebuild
  // every MVT geometry from its coordinate arrays on every animation frame.
  function cachedMvtPath(f,size,close) {
    if(typeof Path2D==='undefined')return null;
    var key=size.toFixed(3)+(close?'p':'l'),cache=f._atlasPathCache||(f._atlasPathCache=[]);
    for(var ci=0;ci<cache.length;ci++)if(cache[ci].key===key)return cache[ci].path;
    var path=new Path2D();
    f.paths.forEach(function(points){points.forEach(function(pt,i){var x=pt[0]/f.extent*size,y=pt[1]/f.extent*size;if(i)path.lineTo(x,y);else path.moveTo(x,y);});if(close)path.closePath();});
    cache.push({key:key,path:path});if(cache.length>3)cache.shift();return path;
  }
  function CanvasMap(opts) {
    var self=this;
    this.el=typeof opts.container==='string'?document.getElementById(opts.container):opts.container;
    this.center=ll(opts.center); this.zoom=opts.zoom||13;this.bearing=0;
    // Keep the offline Canvas renderer on the same expanded v4 coverage as index.html.
    this.limits=Bounds.convert(opts.maxBounds||[[9.9002871,36.6377205],[10.4160749,37.113771]]);
    this.placeLabelMinZoom=typeof opts.placeLabelMinZoom==='number'?opts.placeLabelMinZoom:21;
    this.offlinePlacesMinZoom=Math.max(14,this.placeLabelMinZoom-2.5);
    this.events={}; this.sources={}; this.layers=[]; this.markers=[]; this.images={}; this.cache={}; this.pending={}; this.hits=[]; this.ready=false;
    this.el.innerHTML=''; this.el.style.touchAction='none';
    this.canvas=document.createElement('canvas'); this.canvas.style.cssText='position:absolute;left:0;top:0;width:100%;height:100%;touch-action:none';
    this.el.appendChild(this.canvas); this.ctx=this.canvas.getContext('2d');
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
  CanvasMap.prototype.on=function(type,layer,fn) { if(typeof layer==='function'){fn=layer;layer=null;} (this.events[type]||(this.events[type]=[])).push({layer:layer,fn:fn});return this; };
  CanvasMap.prototype.once=function(type,fn) {var self=this;function cb(e){self.off(type,cb);fn(e);}return this.on(type,cb);};
  CanvasMap.prototype.off=function(type,fn){this.events[type]=(this.events[type]||[]).filter(function(h){return h.fn!==fn;});return this;};
  CanvasMap.prototype.fire=function(type,e) {var self=this;(this.events[type]||[]).slice().forEach(function(h){if(!h.layer) h.fn(e); else if(e.point){var f=self.queryRenderedFeatures(e.point,{layers:Array.isArray(h.layer)?h.layer:[h.layer]});if(f.length){var ev=Object.assign({},e,{features:f});h.fn(ev);}}});return this;};
  CanvasMap.prototype.setStyle=function(style) {var self=this;this.layers=[];this.sources={};(style.layers||[]).forEach(function(l){self.layers.push(l);});Object.keys(style.sources||{}).forEach(function(k){self.addSource(k,style.sources[k]);});};
  CanvasMap.prototype.isStyleLoaded=function(){return this.ready;};
  CanvasMap.prototype.addSource=function(id,src){var obj=Object.assign({},src);obj.setData=function(d){obj.data=d;selfRender();return obj;};var self=this;function selfRender(){self.render();}this.sources[id]=obj;return this;};
  CanvasMap.prototype.getSource=function(id){return this.sources[id];};
  CanvasMap.prototype.removeSource=function(id){delete this.sources[id];return this;};
  CanvasMap.prototype.getLayer=function(id){return this.layers.find(function(l){return l.id===id;});};
  CanvasMap.prototype.addLayer=function(l,before){var i=this.layers.findIndex(function(x){return x.id===before;});if(i<0)this.layers.push(l);else this.layers.splice(i,0,l);this.render();return this;};
  CanvasMap.prototype.removeLayer=function(id){this.layers=this.layers.filter(function(l){return l.id!==id;});this.render();return this;};
  CanvasMap.prototype.moveLayer=function(id){var l=this.getLayer(id);if(l){this.removeLayer(id);this.addLayer(l);}return this;};
  CanvasMap.prototype.setLayoutProperty=function(id,k,v){var l=this.getLayer(id);if(l){(l.layout||(l.layout={}))[k]=v;this.render();}return this;};
  CanvasMap.prototype.getLayoutProperty=function(id,k){var l=this.getLayer(id);return l&&l.layout&&l.layout[k];};
  CanvasMap.prototype.setPaintProperty=function(id,k,v){var l=this.getLayer(id);if(l){(l.paint||(l.paint={}))[k]=v;this.render();}return this;};
  CanvasMap.prototype.getPaintProperty=function(id,k){var l=this.getLayer(id);return l&&l.paint&&l.paint[k];};
  CanvasMap.prototype.setFilter=function(id,f){var l=this.getLayer(id);if(l){l.filter=f;this.render();}return this;};
  CanvasMap.prototype.hasImage=function(id){return !!this.images[id];};
  CanvasMap.prototype.addImage=function(id,data,options){this.images[id]={data:data,pixelRatio:options&&options.pixelRatio||1};this.render();return this;};
  CanvasMap.prototype.getCanvas=function(){return this.canvas;};
  CanvasMap.prototype.getCenter=function(){return this.center;};
  CanvasMap.prototype.getZoom=function(){return this.zoom;};
  CanvasMap.prototype.getBearing=function(){return this.bearing;};
  CanvasMap.prototype.project=function(p){var a=world(p,this.zoom),c=world(this.center,this.zoom),dx=a.x-c.x,dy=a.y-c.y,r=-this.bearing*Math.PI/180,co=Math.cos(r),si=Math.sin(r);return {x:dx*co-dy*si+this.w/2,y:dx*si+dy*co+this.h/2};};
  CanvasMap.prototype.unproject=function(p){var c=world(this.center,this.zoom),dx=p.x-this.w/2,dy=p.y-this.h/2,r=this.bearing*Math.PI/180,co=Math.cos(r),si=Math.sin(r);return unworld({x:c.x+dx*co-dy*si,y:c.y+dx*si+dy*co},this.zoom);};
  CanvasMap.prototype.getBounds=function(){return new Bounds(this.unproject({x:0,y:0}),this.unproject({x:this.w,y:this.h}));};
  CanvasMap.prototype.jumpTo=CanvasMap.prototype.easeTo=CanvasMap.prototype.flyTo=function(o) {
    if(o.center) this.center=ll(o.center); if(o.zoom!==undefined) this.zoom=Math.max(2,Math.min(22,o.zoom));
    if(o.bearing!==undefined){var previous=this.bearing;this.bearing=((Number(o.bearing)%360)+360)%360;if(previous!==this.bearing)this.fire('rotate',{});}
    this.clamp();this.render();this.fire('moveend',{});this.fire('zoomend',{});return this;
  };
  CanvasMap.prototype.clamp=function(){
    if(!this.limits)return;
    var b=this.limits;
    var viewW=this.el.clientWidth||this.w,viewH=this.el.clientHeight||this.h;
    if(!viewW||!viewH){
      this.center.lng=Math.max(b.w,Math.min(b.e,this.center.lng));
      this.center.lat=Math.max(b.s,Math.min(b.n,this.center.lat));
      return;
    }
    // Keep the whole canvas inside the same maxBounds as MapLibre. If the
    // viewport would be larger than the bounds, zoom in to the fit threshold.
    var nw0=world([b.w,b.n],0),se0=world([b.e,b.s],0);
    var width0=Math.max(1,se0.x-nw0.x),height0=Math.max(1,se0.y-nw0.y);
    // Keep a 25% fit margin so the fallback stops zooming out before a
    // renderer or device viewport can expose space beyond any square edge.
    var minZoom=Math.max(2,Math.log(Math.max(viewW/width0,viewH/height0)*1.25)/Math.LN2);
    this.zoom=Math.min(22,Math.max(this.zoom,minZoom));
    var nw=world([b.w,b.n],this.zoom),se=world([b.e,b.s],this.zoom);
    var center=world(this.center,this.zoom);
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
  };
  CanvasMap.prototype.zoomIn=function(){return this.jumpTo({zoom:this.zoom+1});};
  CanvasMap.prototype.zoomOut=function(){return this.jumpTo({zoom:this.zoom-1});};
  CanvasMap.prototype.fitBounds=function(b,o){
    if(!(b instanceof Bounds)) b=Bounds.convert(b);
    o=o||{};var p=o.padding||0;
    if(typeof p==='number')p={top:p,bottom:p,left:p,right:p};
    var top=p.top||0,bottom=p.bottom||0,left=p.left||0,right=p.right||0;
    var width=Math.max(30,this.w-left-right),height=Math.max(30,this.h-top-bottom),z=Math.min(22,o.maxZoom||22);
    while(z>2){var a=world([b.w,b.n],z),c=world([b.e,b.s],z);if(c.x-a.x<=width&&c.y-a.y<=height)break;z-=0.25;}
    var a=world([b.w,b.n],z),c=world([b.e,b.s],z);
    var center=unworld({x:(a.x+c.x)/2+(right-left)/2,y:(a.y+c.y)/2+(bottom-top)/2},z);
    return this.jumpTo({center:center,zoom:z});
  };
  CanvasMap.prototype.resize=function(){this.w=this.el.clientWidth;this.h=this.el.clientHeight;var d=Math.min(2,window.devicePixelRatio||1);this.canvas.width=Math.round(this.w*d);this.canvas.height=Math.round(this.h*d);this.dpr=d;this.clamp();this.render();return this;};
  CanvasMap.prototype.bindInput=function(){
    var self=this,pts={},drag=null,moved=false,pinch=0,pinchAngle=0;
    function point(e){var r=self.canvas.getBoundingClientRect();return {x:e.clientX-r.left,y:e.clientY-r.top};}
    function distance(){var a=Object.keys(pts);if(a.length<2)return 0;var p=pts[a[0]],q=pts[a[1]];return Math.hypot(p.x-q.x,p.y-q.y);}
    function angle(){var a=Object.keys(pts);if(a.length<2)return 0;var p=pts[a[0]],q=pts[a[1]];return Math.atan2(q.y-p.y,q.x-p.x);}
    this.canvas.addEventListener('pointerdown',function(e){var p=point(e);pts[e.pointerId]=p;self.canvas.setPointerCapture(e.pointerId);drag={p:p,c:world(self.center,self.zoom)};moved=false;pinch=distance();pinchAngle=angle();});
    this.canvas.addEventListener('pointermove',function(e){if(!pts[e.pointerId])return;var p=point(e);pts[e.pointerId]=p;var dist=distance();
      if(dist&&pinch){var nextAngle=angle(),delta=(nextAngle-pinchAngle)*180/Math.PI;while(delta>180)delta-=360;while(delta< -180)delta+=360;self.bearing=(self.bearing-delta+360)%360;if(Math.abs(delta)>.05)self.fire('rotate',{});self.zoom=Math.max(2,Math.min(22,self.zoom+Math.log(dist/pinch)/Math.LN2));pinch=dist;pinchAngle=nextAngle;moved=true;self.clamp();self.render();return;}
      if(!drag)return;var dx=p.x-drag.p.x,dy=p.y-drag.p.y;if(!moved&&Math.hypot(dx,dy)>4){moved=true;self.fire('dragstart',{});}
      if(moved){var rr=self.bearing*Math.PI/180,co=Math.cos(rr),si=Math.sin(rr),wx=dx*co-dy*si,wy=dx*si+dy*co;self.center=unworld({x:drag.c.x-wx,y:drag.c.y-wy},self.zoom);self.clamp();self.render();}
    });
    function end(e){if(!pts[e.pointerId])return;var p=point(e);delete pts[e.pointerId];if(!moved&&e.type==='pointerup')self.fire('click',{point:p,lngLat:self.unproject(p),originalEvent:e});else {self.fire('moveend',{});self.fire('zoomend',{});}drag=null;pinch=0;}
    this.canvas.addEventListener('pointerup',end);this.canvas.addEventListener('pointercancel',end);
    this.canvas.addEventListener('wheel',function(e){e.preventDefault();self.jumpTo({zoom:self.zoom+(e.deltaY<0?1:-1)});},{passive:false});
    window.addEventListener('resize',function(){self.resize();});
  };
  CanvasMap.prototype.render=function(){var self=this;if(this.frame)return;this.frame=requestAnimationFrame(function(){self.frame=0;self.draw();});};
  CanvasMap.prototype.tile=function(z,x,y){
    var self=this,key='v'+z+'/'+x+'/'+y;
    if(this.cache[key])return this.cache[key];
    if(!this.pending[key]&&this.archive){
      this.pending[key]=true;
      this.archive.getZxy(z,x,y).then(function(t){
        if(!t){self.cache[key]=false;return;}
        self.cache[key]=decodeTile(t.data);self.render();
        var keys=Object.keys(self.cache);
        if(keys.length>160) { delete self.cache[keys[0]]; delete self.pending[keys[0]]; }
      }).catch(function(e){console.warn('[Atlas Canvas] '+e.message);});
    }
    return null;
  };
  CanvasMap.prototype.draw=function(){
    var actualW=this.el.clientWidth,actualH=this.el.clientHeight;
    if(actualW&&actualH&&(actualW!==this.w||actualH!==this.h)){this.resize();return;}
    var ctx=this.ctx;if(!ctx||!this.w||!this.h)return;
    // Reapply the geographic cap immediately before painting, including after
    // zoom or layout changes that bypass a normal drag event.
    this.clamp();
    this.hits=[];
    ctx.setTransform(this.dpr,0,0,this.dpr,0,0);ctx.clearRect(0,0,this.w,this.h);
    var bg=this.getLayer('background');ctx.fillStyle=bg&&bg.paint&&bg.paint['background-color']||'#f5f3f0';ctx.fillRect(0,0,this.w,this.h);
    var z=Math.min(14,Math.floor(this.zoom)+1),scale=Math.pow(2,this.zoom+1-z),c=world(this.center,this.zoom);
    c={x:c.x/scale,y:c.y/scale};
    var left=c.x-this.w/(2*scale),top=c.y-this.h/(2*scale),size=256*scale;
    var tiles=[],tileCount=Math.pow(2,z);
    for(var x=Math.floor(left/256);x<=Math.floor((left+this.w/scale)/256);x++)
      for(var y=Math.floor(top/256);y<=Math.floor((top+this.h/scale)/256);y++){
        if(x<0||y<0||x>=tileCount||y>=tileCount)continue;
        var tile=this.tile(z,x,y);if(tile) tiles.push({data:tile,x:(x*256-left)*scale,y:(y*256-top)*scale});
      }
    ctx.save();ctx.translate(this.w/2,this.h/2);ctx.rotate(-this.bearing*Math.PI/180);ctx.translate(-this.w/2,-this.h/2);
    {
      var self=this;
      this.layers.forEach(function(l){
        if(l.source!=='omt'||!l['source-layer']||!self.layerVisible(l))return;
        tiles.forEach(function(t){var fs=t.data[l['source-layer']]||[];if(!fs.length)return;
          ctx.save();ctx.translate(t.x,t.y);ctx.beginPath();ctx.rect(0,0,size,size);ctx.clip();
          fs.forEach(function(f){if(l.filter&&!expr(l.filter,f.properties,z,f.type))return;
            var p=l.paint||{},color=expr(p[l.type+'-color'],f.properties,self.zoom,f.type);
            if(l.type==='fill'&&f.type!==3||l.type==='line'&&f.type===1||l.type==='circle'&&f.type!==1)return;
            if(l.type==='fill'||l.type==='line'||l.type==='circle'){
              if(!color)return;var shape=l.type==='circle'?null:cachedMvtPath(f,size,l.type==='fill');
              if(!shape){ctx.beginPath();f.paths.forEach(function(path){path.forEach(function(pt,i){var px=pt[0]/f.extent*size,py=pt[1]/f.extent*size;if(l.type==='circle'){ctx.moveTo(px+2,py);ctx.arc(px,py,2,0,Math.PI*2);}else if(!i)ctx.moveTo(px,py);else ctx.lineTo(px,py);});if(l.type==='fill')ctx.closePath();});shape=null;}
              var opacity=expr(p[l.type+'-opacity'],f.properties,self.zoom,f.type);ctx.globalAlpha=opacity===undefined?1:opacity;
              if(l.type==='line'){var lineWidth=Number(expr(p['line-width'],f.properties,self.zoom,f.type))||1;if(l['source-layer']==='streets'&&['streets-residential','streets-unclassified','streets-pedestrian'].indexOf(l.id)>=0)lineWidth=Math.max(1,lineWidth);ctx.strokeStyle=color;ctx.lineWidth=lineWidth;ctx.lineJoin='round';ctx.lineCap='round';var dash=p['line-dasharray'];if(dash&&dash.stops)dash=expr(dash,f.properties,self.zoom,f.type);if(Array.isArray(dash))ctx.setLineDash(dash.map(function(v){return Number(v)*lineWidth;}));if(shape)ctx.stroke(shape);else ctx.stroke();if(Array.isArray(dash))ctx.setLineDash([]);}
              else {ctx.fillStyle=color;if(shape)ctx.fill(shape,'evenodd');else ctx.fill('evenodd');}ctx.globalAlpha=1;
            } else if(l.type==='symbol'&&l.layout&&l.layout['text-field']&&f.paths[0]&&f.paths[0][0]){
              var path=f.paths[0],pt=path[Math.floor(path.length/2)];
              var text=expr(l.layout['text-field'],f.properties,self.zoom,f.type);
              var sx=pt[0]/f.extent*size,sy=pt[1]/f.extent*size;
              var icon=expr(l.layout['icon-image'],f.properties,self.zoom,f.type);
              var sprite=self.spriteIndex&&self.spriteIndex[icon];
              if(sprite&&self.spriteImage.complete&&self.spriteImage.naturalWidth){
                var ratio=sprite.pixelRatio||1,sz=Number(expr(l.layout['icon-size'],f.properties,self.zoom,f.type))||1;
                var iw=sprite.width/ratio*sz,ih=sprite.height/ratio*sz;
                ctx.drawImage(self.spriteImage,sprite.x,sprite.y,sprite.width,sprite.height,sx-iw/2,sy-ih/2,iw,ih);
              }
              if(typeof text==='string'&&text){var textSize=Number(expr(l.layout['text-size'],f.properties,self.zoom,f.type))||11;if(l.id==='district-label-points')textSize*=1.3;ctx.font=textSize+'px sans-serif';ctx.textAlign='center';ctx.strokeStyle=p['text-halo-color']||'#fff';ctx.lineWidth=l.id==='district-label-points'?3.5:2.5;ctx.strokeText(text,sx,sy);ctx.fillStyle=p['text-color']||'#333';ctx.fillText(text,sx,sy);}
            }
          });ctx.restore();
        });
      });
    }
    ctx.restore();
    var self=this;
    this.layers.forEach(function(l){var s=self.sources[l.source];if(!s||s.type!=='geojson'||!s.data||!self.layerVisible(l))return;
      var features=s.data.type==='FeatureCollection'?s.data.features:[s.data];
      features.forEach(function(f){if(!f.geometry||l.filter&&!expr(l.filter,f.properties||{},self.zoom,0))return;
        var g=f.geometry,p=l.paint||{},props=f.properties||{},color=expr(p['line-color']||p['circle-color']||p['text-color'],props,self.zoom,0)||'#2563eb';
        if(g.type==='LineString'&&l.type==='line'){ctx.beginPath();g.coordinates.forEach(function(c,i){var q=self.project(c);if(i)ctx.lineTo(q.x,q.y);else ctx.moveTo(q.x,q.y);});ctx.strokeStyle=color;ctx.lineWidth=Number(p['line-width'])||4;ctx.lineJoin='round';ctx.lineCap='round';ctx.setLineDash(p['line-dasharray']?[4,5]:[]);ctx.globalAlpha=p['line-opacity']===undefined?1:p['line-opacity'];ctx.stroke();ctx.setLineDash([]);ctx.globalAlpha=1;}
        // Canvas fallback support for MapLibre's symbol-placement: line. Route
        // arrows follow the projected path and keep the direction of travel.
        if((g.type==='LineString'||g.type==='MultiLineString')&&l.type==='symbol'&&l.layout&&l.layout['symbol-placement']==='line'){
          var paths=g.type==='LineString'?[g.coordinates]:g.coordinates,layout=l.layout;
          var iconId=expr(layout['icon-image'],props,self.zoom,0), image=self.images[iconId], sprite=self.spriteIndex&&self.spriteIndex[iconId];
          var textValue=expr(layout['text-field'],props,self.zoom,0), textSize=Number(expr(layout['text-size'],props,self.zoom,0))||16;
          var iconSize=Number(expr(layout['icon-size'],props,self.zoom,0))||1;
          var spacing=Number(expr(layout['symbol-spacing'],props,self.zoom,0))||180;
          paths.forEach(function(coords){
            if(!coords||coords.length<2)return;
            var pts=coords.map(function(c){return self.project(c);}), total=0, next=spacing*0.5;
            for(var si=1;si<pts.length;si++){
              var a=pts[si-1],b=pts[si],dx=b.x-a.x,dy=b.y-a.y,len=Math.sqrt(dx*dx+dy*dy);
              if(!len)continue;
              var angle=Math.atan2(dy,dx), travelled=0;
              while(next<=total+len){
                travelled=next-total;
                var ax=a.x+dx*(travelled/len),ay=a.y+dy*(travelled/len);
                if(ax>=-30&&ay>=-30&&ax<=self.w+30&&ay<=self.h+30){
                  ctx.save();ctx.translate(ax,ay);ctx.rotate(angle);
                  if(sprite&&self.spriteImage.complete&&self.spriteImage.naturalWidth){
                    var sr=sprite.pixelRatio||1,sw=sprite.width/sr*iconSize,sh=sprite.height/sr*iconSize;
                    ctx.drawImage(self.spriteImage,sprite.x,sprite.y,sprite.width,sprite.height,-sw/2,-sh/2,sw,sh);
                  }else if(image&&image.data&&image.data.width&&image.data.height){
                    var pixels=image.data;
                    if(!image._atlasCanvas){var cv=document.createElement('canvas');cv.width=pixels.width;cv.height=pixels.height;cv.getContext('2d').putImageData(pixels,0,0);image._atlasCanvas=cv;}
                    var ir=image.pixelRatio||2,iw=pixels.width/ir*iconSize,ih=pixels.height/ir*iconSize;
                    ctx.drawImage(image._atlasCanvas,-iw/2,-ih/2,iw,ih);
                  }else if(textValue){
                    ctx.font='bold '+textSize+'px sans-serif';ctx.textAlign='center';ctx.textBaseline='middle';
                    var halo=Number(expr(p['text-halo-width'],props,self.zoom,0))||0;
                    if(halo){ctx.lineWidth=halo*2;ctx.strokeStyle=expr(p['text-halo-color'],props,self.zoom,0)||'#fff';ctx.strokeText(textValue,0,0);}
                    ctx.fillStyle=expr(p['text-color'],props,self.zoom,0)||color;ctx.fillText(textValue,0,0);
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
          });
        }
        if(g.type==='Point'&&(l.type==='circle'||l.type==='symbol')){
          var q=self.project(g.coordinates);
          if(q.x < -50 || q.y < -50 || q.x > self.w+50 || q.y > self.h+50)return;
          self.hits.push({layer:l.id,point:q,feature:f});
          if(l.type==='circle'){
            var radius=Number(p['circle-radius'])||5;ctx.beginPath();ctx.arc(q.x,q.y,radius,0,Math.PI*2);ctx.fillStyle=color;ctx.fill();
            if(p['circle-stroke-width']){ctx.strokeStyle=expr(p['circle-stroke-color'],props,self.zoom,0)||'#fff';ctx.lineWidth=p['circle-stroke-width'];ctx.stroke();}
          }else{
            var icon=expr(l.layout&&l.layout['icon-image'],props,self.zoom,0), image=self.images[icon], sprite=self.spriteIndex&&self.spriteIndex[icon];
            if(sprite&&self.spriteImage.complete&&self.spriteImage.naturalWidth){
              var ratio=sprite.pixelRatio||1,sz=Number(expr(l.layout['icon-size'],props,self.zoom,0))||1;
              var iw=sprite.width/ratio*sz,ih=sprite.height/ratio*sz;
              ctx.drawImage(self.spriteImage,sprite.x,sprite.y,sprite.width,sprite.height,q.x-iw/2,q.y-ih/2,iw,ih);
            }
            if(image){
              var pixels=image.data;
              if(pixels&&pixels.width&&pixels.height){
                if(!image._atlasCanvas){
                  var cv=document.createElement('canvas');cv.width=pixels.width;cv.height=pixels.height;
                  cv.getContext('2d').putImageData(pixels,0,0);image._atlasCanvas=cv;
                }
                var ratio=image.pixelRatio||2,iw=pixels.width/ratio,ih=pixels.height/ratio;
                ctx.drawImage(image._atlasCanvas,q.x-iw/2,q.y-ih/2,iw,ih);
              }
            }
            var label=expr(l.layout&&l.layout['text-field'],props,self.zoom,0);
            if(label){ctx.font='11px sans-serif';ctx.fillStyle=color;ctx.fillText(label,q.x+5,q.y-5);}
          }
        }
      });
    });
    this.markers.forEach(function(m){m.update();});
  };
  CanvasMap.prototype.layerVisible=function(l){
    var minzoom=l.minzoom||0;
    // The PMTiles contains residential/unclassified roads from z12 and
    // pedestrian paths from z13. The WebGL style waits one zoom later.
    var earlyRoadMinZoom={'streets-tertiary':10,'streets-residential':12,'streets-unclassified':12,'streets-pedestrian':13};
    if(earlyRoadMinZoom[l.id]!==undefined)minzoom=Math.min(minzoom,earlyRoadMinZoom[l.id]);
    var isOfflinePlace=l.id==='places-labels';
    if(isOfflinePlace)minzoom=Math.min(minzoom,this.offlinePlacesMinZoom);
    if(this.zoom<minzoom||this.zoom>=(l.maxzoom===undefined?25:l.maxzoom)||l.layout&&l.layout.visibility==='none')return false;
    // Enforce the close-up label limit independently of the style on the 2D renderer.
    if(isOfflinePlace)return this.zoom>=this.offlinePlacesMinZoom;
    var placeLabels=['place-labels','pois','public-transport','sites-generic-label','street-labels'];
    return placeLabels.indexOf(l.id)<0||this.zoom>=this.placeLabelMinZoom;
  };
  CanvasMap.prototype.queryRenderedFeatures=function(point,options){
    var layers=options&&options.layers;
    return this.hits.filter(function(h){return (!layers||layers.indexOf(h.layer)>=0)&&Math.hypot(h.point.x-point.x,h.point.y-point.y)<14;}).map(function(h){return h.feature;});
  };
  CanvasMap.prototype.querySourceFeatures=function(){return [];};
  function Marker(o){o=o||{};this.el=o.element||document.createElement('div');if(!o.element){this.el.style.cssText='width:20px;height:20px;border:2px solid white;border-radius:50%;background:'+(o.color||'#e33');}this.el.style.position='absolute';this.el.style.zIndex=3;this.anchor=o.anchor||'center';}
  Marker.prototype.setLngLat=function(p){this.pos=ll(p);this.update();return this;};
  Marker.prototype.getLngLat=function(){return this.pos;};
  Marker.prototype.addTo=function(m){this.map=m;m.markers.push(this);m.el.appendChild(this.el);this.update();return this;};
  Marker.prototype.update=function(){if(!this.map||!this.pos)return;var p=this.map.project(this.pos);this.el.style.left=p.x+'px';this.el.style.top=p.y+'px';this.el.style.transform=this.anchor==='bottom'?'translate(-50%,-100%)':'translate(-50%,-50%)';if(this.popup&&this.popup.node){this.popup.node.style.left=p.x+'px';this.popup.node.style.top=p.y+'px';}};
  Marker.prototype.remove=function(){if(this.map)this.map.markers=this.map.markers.filter(function(m){return m.el!==this.el;},this);if(this.el.parentNode)this.el.parentNode.removeChild(this.el);this.map=null;return this;};
  Marker.prototype.setPopup=function(p){this.popup=p;var self=this;this.el.addEventListener('click',function(e){e.stopPropagation();self.togglePopup();});return this;};
  Marker.prototype.togglePopup=function(){if(!this.popup||!this.map)return this;if(this.popup.node){this.popup.node.remove();this.popup.node=null;}else this.popup.setLngLat(this.pos).addTo(this.map);return this;};
  function Popup(){ }
  Popup.prototype.setLngLat=function(p){this.pos=ll(p);return this;};
  Popup.prototype.setHTML=function(h){this.html=h;return this;};
  Popup.prototype.addTo=function(m){var p=m.project(this.pos);this.node=document.createElement('div');this.node.style.cssText='position:absolute;z-index:8;background:white;color:#222;padding:10px;border-radius:8px;transform:translate(-50%,-110%);';this.node.style.left=p.x+'px';this.node.style.top=p.y+'px';this.node.innerHTML=this.html||'';m.el.appendChild(this.node);return this;};
  window.atlasCanvasGL={Map:CanvasMap,Marker:Marker,Popup:Popup,LngLatBounds:Bounds,setRTLTextPlugin:function(){},addProtocol:function(){}};
}());
