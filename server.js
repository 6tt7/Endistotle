#!/usr/bin/env node
/*
 * Endistotle proxy server.
 *
 * A tiny zero-dependency web proxy so the mini-VM browser can load sites that
 * normally refuse to be shown in a frame (X-Frame-Options / CSP frame-ancestors).
 * It fetches pages on the server side, strips the blocking headers, and rewrites
 * links/resources so everything routes back through the proxy.
 *
 * Run (needs Node 18+, no npm install):
 *     node server.js
 *     # then open http://localhost:8080/ in your browser
 *
 * Change the port:  PORT=9000 node server.js
 *
 * NOTE: this is a real proxy, not magic. It handles most ordinary sites well.
 * Heavy single-page apps with bot-detection (TikTok, some Google/Cloudflare
 * flows) may still break, and live WebSocket features (chat, some video) are
 * not proxied.
 */

'use strict';

const http = require('http');
const https = require('https');
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const PORT = process.env.PORT || 8080;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

// ---- static files served from this folder --------------------------------
const STATIC = {
  '/': 'vm.html',
  '/vm.html': 'vm.html',
  '/index.html': 'index.html',
  '/bookmarklet.js': 'bookmarklet.js',
};
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

// ---- client script injected into every proxied HTML page -----------------
// Reroutes dynamic requests (fetch / XHR / new elements) back through /go/.
const CLIENT = `<script>(function(){
  try{
    var href = location.href;
    var i = href.indexOf('/go/');
    var BASE = i >= 0 ? href.slice(i + 4) : href;        // the real site URL
    function P(u){
      try{
        if (u == null) return u; u = '' + u;
        if (!u) return u;
        if (/^\\/go\\//.test(u)) return u;
        if (/^(data:|blob:|javascript:|about:|mailto:|tel:|#)/i.test(u)) return u;
        return '/go/' + new URL(u, BASE).href;
      } catch(e){ return u; }
    }
    window.__P = P;
    var of = window.fetch;
    if (of) window.fetch = function(input, init){
      try{
        if (typeof input === 'string') input = P(input);
        else if (input && input.url) input = new Request(P(input.url), input);
      } catch(e){}
      return of.call(this, input, init);
    };
    var xo = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function(m, u){
      try{ u = P(u); } catch(e){}
      return xo.apply(this, [m, u].concat([].slice.call(arguments, 2)));
    };
    var sa = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function(n, v){
      try{ if (/^(src|href|action|poster|formaction)$/i.test(n)) v = P(v); } catch(e){}
      return sa.call(this, n, v);
    };
    function fix(el){
      if (!el || el.nodeType !== 1) return;
      ['src','href','action','poster'].forEach(function(a){
        var v = el.getAttribute && el.getAttribute(a);
        if (v && !/^\\/go\\//.test(v) && !/^(data:|blob:|javascript:|about:|mailto:|tel:|#)/i.test(v)) {
          try{ sa.call(el, a, P(v)); } catch(e){}
        }
      });
    }
    new MutationObserver(function(muts){
      muts.forEach(function(m){
        m.addedNodes && m.addedNodes.forEach(function(n){
          fix(n);
          if (n.querySelectorAll) n.querySelectorAll('[src],[href],[action],[poster]').forEach(fix);
        });
      });
    }).observe(document.documentElement, { childList: true, subtree: true });
  } catch(e){}
})();</script>`;

// ---------------------------------------------------------------------------
function send(res, status, headers, body) {
  res.writeHead(status, headers);
  res.end(body);
}

function serveStatic(res, file) {
  const full = path.join(__dirname, file);
  fs.readFile(full, (err, buf) => {
    if (err) return send(res, 404, { 'content-type': 'text/plain' }, 'Not found');
    const ext = path.extname(file).toLowerCase();
    send(res, 200, { 'content-type': MIME[ext] || 'application/octet-stream' }, buf);
  });
}

// everything after "/go/" is the raw target URL (may include its own ?query)
function targetFrom(reqUrl) {
  const raw = reqUrl.slice(reqUrl.indexOf('/go/') + 4);
  if (!raw) return null;
  let u = raw;
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u; // tolerate /go/example.com
  try { return new URL(u); } catch { return null; }
}

function proxyUrl(abs) { return '/go/' + abs; }

function isSkippable(v) {
  return !v || /^(data:|blob:|javascript:|about:|mailto:|tel:|#)/i.test(v.trim());
}
function abs(v, base) {
  const s = (v || '').trim();
  if (isSkippable(s)) return v;
  try { return proxyUrl(new URL(s, base).href); } catch { return v; }
}

function rewriteCss(css, base) {
  return css
    .replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (m, q, u) => `url(${q}${abs(u, base)}${q})`)
    .replace(/@import\s+(['"])([^'"]+)\1/gi, (m, q, u) => `@import ${q}${abs(u, base)}${q}`);
}

function rewriteHtml(html, base) {
  // SRI + nonces break once we modify the body
  html = html.replace(/\s(integrity|nonce)=("[^"]*"|'[^']*')/gi, '');
  // meta CSP tags
  html = html.replace(/<meta[^>]+http-equiv=["']?content-security-policy["']?[^>]*>/gi, '');
  // url-bearing attributes
  html = html.replace(
    /\b(href|src|action|poster|formaction|data-src|data-href)\s*=\s*("([^"]*)"|'([^']*)')/gi,
    (m, attr, _q, dq, sq) => {
      const val = dq !== undefined ? dq : sq;
      return `${attr}="${abs(val, base)}"`;
    });
  // srcset (comma-separated "url 2x" candidates)
  html = html.replace(/\bsrcset\s*=\s*("([^"]*)"|'([^']*)')/gi, (m, _q, dq, sq) => {
    const val = dq !== undefined ? dq : sq;
    const out = val.split(',').map(part => {
      const seg = part.trim().split(/\s+/);
      seg[0] = abs(seg[0], base);
      return seg.join(' ');
    }).join(', ');
    return `srcset="${out}"`;
  });
  // CSS inside <style> blocks and style="" attributes
  html = html.replace(/<style([^>]*)>([\s\S]*?)<\/style>/gi, (m, a, css) => `<style${a}>${rewriteCss(css, base)}</style>`);
  html = html.replace(/\bstyle\s*=\s*"([^"]*)"/gi, (m, css) => `style="${rewriteCss(css, base)}"`);
  // meta refresh
  html = html.replace(/(<meta[^>]+http-equiv=["']?refresh["']?[^>]*content=["'][^"']*url=)([^"']+)/gi,
    (m, pre, u) => pre + abs(u, base));
  // inject our client runtime as early as possible
  if (/<head[^>]*>/i.test(html)) html = html.replace(/<head[^>]*>/i, m => m + CLIENT);
  else if (/<html[^>]*>/i.test(html)) html = html.replace(/<html[^>]*>/i, m => m + CLIENT);
  else html = CLIENT + html;
  return html;
}

function fixCookie(c) {
  // scope cookies to the proxy origin instead of the real site
  return c.replace(/;\s*domain=[^;]*/gi, '')
          .replace(/;\s*secure/gi, '')
          .replace(/;\s*samesite=[^;]*/gi, '');
}

function decompress(buf, enc, cb) {
  if (/br/i.test(enc)) return zlib.brotliDecompress(buf, (e, r) => cb(e ? buf : r));
  if (/gzip/i.test(enc)) return zlib.gunzip(buf, (e, r) => cb(e ? buf : r));
  if (/deflate/i.test(enc)) return zlib.inflate(buf, (e, r) => cb(e ? buf : r));
  cb(buf);
}

function doProxy(req, res, target, depth) {
  if (depth > 6) return send(res, 508, { 'content-type': 'text/plain' }, 'Too many redirects');
  const mod = target.protocol === 'http:' ? http : https;

  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (/^(host|origin|referer|connection|accept-encoding|cookie)$/i.test(k)) continue;
    headers[k] = v;
  }
  headers['host'] = target.host;
  headers['user-agent'] = req.headers['user-agent'] || UA;
  headers['referer'] = target.origin + '/';
  headers['accept-encoding'] = 'gzip, deflate, br';
  if (req.headers['cookie']) headers['cookie'] = req.headers['cookie'];

  const up = mod.request(target, { method: req.method, headers }, pres => {
    const h = {};
    for (const [k, v] of Object.entries(pres.headers)) h[k.toLowerCase()] = v;

    // follow redirects ourselves so we can keep them inside the proxy
    if ([301, 302, 303, 307, 308].includes(pres.statusCode) && h['location']) {
      let loc;
      try { loc = new URL(h['location'], target); } catch { loc = null; }
      if (loc) {
        pres.resume();
        if (pres.statusCode === 303 || req.method === 'HEAD' || req.method === 'GET') {
          return doProxy({ ...req, method: 'GET', headers: req.headers }, res, loc, depth + 1);
        }
        return doProxy(req, res, loc, depth + 1);
      }
    }

    // strip the headers that block framing / rewriting
    delete h['x-frame-options'];
    delete h['content-security-policy'];
    delete h['content-security-policy-report-only'];
    delete h['x-content-type-options'];
    delete h['content-length'];
    delete h['strict-transport-security'];
    delete h['report-to'];
    delete h['cross-origin-opener-policy'];
    delete h['cross-origin-embedder-policy'];
    delete h['cross-origin-resource-policy'];
    if (h['set-cookie']) {
      h['set-cookie'] = (Array.isArray(h['set-cookie']) ? h['set-cookie'] : [h['set-cookie']]).map(fixCookie);
    }

    const ctype = (h['content-type'] || '').toLowerCase();
    const isHtml = /text\/html|application\/xhtml/.test(ctype);
    const isCss = /text\/css/.test(ctype);

    if (isHtml || isCss) {
      const chunks = [];
      pres.on('data', c => chunks.push(c));
      pres.on('end', () => {
        decompress(Buffer.concat(chunks), h['content-encoding'] || '', buf => {
          delete h['content-encoding'];
          let body = buf.toString('utf8');
          body = isHtml ? rewriteHtml(body, target.href) : rewriteCss(body, target.href);
          delete h['content-length'];
          res.writeHead(pres.statusCode, h);
          res.end(Buffer.from(body, 'utf8'));
        });
      });
    } else {
      res.writeHead(pres.statusCode, h);
      pres.pipe(res);
    }
  });

  up.on('error', err => {
    if (!res.headersSent) send(res, 502, { 'content-type': 'text/plain' },
      'Proxy error reaching ' + target.href + '\n' + err.message);
  });

  if (req.method !== 'GET' && req.method !== 'HEAD' && typeof req.pipe === 'function') req.pipe(up);
  else up.end();
}

// ---------------------------------------------------------------------------
const server = http.createServer((req, res) => {
  // allow the VM page (served from anywhere) to use this proxy cross-origin
  res.setHeader('access-control-allow-origin', '*');

  if (req.url.startsWith('/go/') || req.url === '/go/') {
    const target = targetFrom(req.url);
    if (!target) return send(res, 400, { 'content-type': 'text/plain' }, 'Bad target URL');
    return doProxy(req, res, target, 0);
  }
  const clean = req.url.split('?')[0];
  if (STATIC[clean]) return serveStatic(res, STATIC[clean]);
  send(res, 404, { 'content-type': 'text/plain' }, 'Not found');
});

server.listen(PORT, () => {
  console.log('Endistotle proxy running:');
  console.log('  open  http://localhost:' + PORT + '/');
  console.log('  (proxy endpoint is  http://localhost:' + PORT + '/go/<url>)');
});
