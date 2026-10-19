'use strict';
// HTTP 响应的统一安全头与 JSON 读写。鉴权、Host、同源校验仍在 server.js 的入口处统一做。
const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
  'X-Frame-Options': 'DENY',
};

function send(res, status, body, type = 'application/json; charset=utf-8', extra = {}) {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': type, ...SEC_HEADERS, ...extra });
  res.end(data);
}

const ok = (res, body) => send(res, 200, body);
const fail = (res, status, message) => send(res, status, { error: message });

function readBody(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('请求体过大'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const s = Buffer.concat(chunks).toString('utf8');
      if (!s) return resolve({});
      try {
        const body = JSON.parse(s);
        // 路由假定 body 是普通对象；null/数组/字符串会让 body.xxx 变成 500。
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return reject(Object.assign(new Error('请求体必须是 JSON 对象'), { status: 400 }));
        }
        resolve(body);
      } catch (e) {
        if (e && e.status) return reject(e);
        reject(Object.assign(new Error('JSON 格式错误'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

module.exports = { SEC_HEADERS, send, ok, fail, readBody };
