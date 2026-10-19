'use strict';
// 静态资源：只允许 web/ 下白名单扩展名，index.html 注入一次性 token。
const fsp = require('fs').promises;
const path = require('path');
const U = require('../util');
const { send, fail } = require('./security');

const STATIC_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
};
const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

async function serveStatic(req, res, urlPath, { webDir, token }) {
  let rel;
  try { rel = urlPath === '/' ? 'index.html' : decodeURIComponent(urlPath.slice(1)); }
  catch { return fail(res, 404, 'not found'); }
  const file = path.resolve(webDir, rel);
  if (!U.isInside(webDir, file) || file === path.resolve(webDir)) return fail(res, 404, 'not found');
  const type = STATIC_TYPES[path.extname(file).toLowerCase()];
  if (!type) return fail(res, 404, 'not found');
  let data;
  try { data = await fsp.readFile(file); } catch { return fail(res, 404, 'not found'); }
  if (rel === 'index.html') data = data.toString('utf8').replace('{{CM_TOKEN}}', token);
  send(res, 200, data, type, { 'Content-Security-Policy': CSP });
}

module.exports = { STATIC_TYPES, CSP, serveStatic };
