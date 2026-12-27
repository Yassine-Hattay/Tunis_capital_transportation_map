// Installed in the page and in MapLibre's worker on older WebViews.
function atlasInstallAbortCompat() {
  var root = typeof self !== 'undefined' ? self : this;
  if (typeof root.AbortController === 'function') return;

  function abortError() {
    var error = new Error('The operation was aborted.');
    error.name = 'AbortError';
    return error;
  }

  function Signal() {
    this.aborted = false;
    this.reason = undefined;
    this.onabort = null;
    this._listeners = [];
  }
  Signal.prototype.addEventListener = function(type, listener) {
    if (type === 'abort' && typeof listener === 'function' && this._listeners.indexOf(listener) < 0) this._listeners.push(listener);
  };
  Signal.prototype.removeEventListener = function(type, listener) {
    if (type !== 'abort') return;
    var index = this._listeners.indexOf(listener);
    if (index >= 0) this._listeners.splice(index, 1);
  };
  Signal.prototype.throwIfAborted = function() {
    if (this.aborted) throw this.reason;
  };
  function Controller() { this.signal = new Signal(); }
  Controller.prototype.abort = function(reason) {
    var signal = this.signal;
    if (signal.aborted) return;
    signal.aborted = true;
    signal.reason = reason === undefined ? abortError() : reason;
    var event = { type: 'abort', target: signal };
    var listeners = signal._listeners.slice();
    if (typeof signal.onabort === 'function') listeners.unshift(signal.onabort);
    listeners.forEach(function(listener) { listener.call(signal, event); });
  };
  root.AbortController = Controller;
  root.AbortSignal = Signal;

  // Older fetch implementations cannot consume the fallback signal.
  // Reject on abort while allowing the underlying request to finish.
  if (typeof root.fetch === 'function') {
    var originalFetch = root.fetch;
    root.fetch = function(input, options) {
      var signal = options && options.signal;
      if (!(signal instanceof Signal)) return originalFetch.call(root, input, options);
      if (signal.aborted) return Promise.reject(signal.reason);
      var clean = {};
      Object.keys(options).forEach(function(key) { if (key !== 'signal') clean[key] = options[key]; });
      return new Promise(function(resolve, reject) {
        function onAbort() { reject(signal.reason); }
        signal.addEventListener('abort', onAbort);
        Promise.resolve().then(function() {
          if (signal.aborted) throw signal.reason;
          return originalFetch.call(root, input, clean);
        }).then(function(response) {
          signal.removeEventListener('abort', onAbort);
          resolve(response);
        }, function(error) {
          signal.removeEventListener('abort', onAbort);
          reject(error);
        });
      });
    };
  }
}
atlasInstallAbortCompat();
