export const signupPath = '/api/v1/public/proof-pilot';
export const chatPath = '/api/v1/public/chat?tenant=qa-browser';
// The server and browser guard use the same exact, static source list.
export const publicAssets = Object.freeze({
  '/dashboard/signup.html': 'public/signup.html',
  '/dashboard/pilot-signup.js': 'public/pilot-signup.js',
  '/dashboard/sales.css': 'public/sales.css',
  '/dashboard/sales.js': 'public/sales.js',
  '/dashboard/demo-calls.js': 'public/demo-calls.js',
  '/dashboard/sales-math.js': 'public/sales-math.js',
  '/public/bookedradar-chat.js': 'public/bookedradar-chat.js',
  '/website/src/demo-chat.js': 'website/src/demo-chat.js'
});
export const assetPaths = new Set([
  ...Object.keys(publicAssets), '/qa/chat.html', '/qa/demo.html', '/favicon.ico'
]);
export function allowedRequest(rawURL, method, origin) {
  const url = new URL(rawURL);
  if (url.origin !== origin) return false;
  const target = url.pathname + url.search;
  return method === 'GET' ? assetPaths.has(target)
    : method === 'POST' && (target === signupPath || target === chatPath);
}
export function syntheticBody(target, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  if (target === chatPath) return Object.keys(body).sort().join(',') === 'message,sessionId'
    && ['', 'qa-session'].includes(body.sessionId)
    && typeof body.message === 'string' && /^SYNTHETIC QA [a-z ]{1,100}$/.test(body.message);
  if (target !== signupPath) return false;
  const fields = new Set(['name', 'business', 'email', 'contactPreference', 'phone', 'trade', 'serviceArea', 'businessHours', 'services', 'currentWorkflow', 'website', 'goal', 'company_url']);
  return Object.keys(body).every(key => fields.has(key))
    && body.name === 'Synthetic Visitor' && body.business === 'Synthetic QA'
    && ['visitor@example.invalid', 'changed@example.invalid'].includes(body.email)
    && ['email', 'phone'].includes(body.contactPreference)
    && (body.phone === undefined || body.phone === '+12025550100')
    && [...fields].filter(key => !['name', 'business', 'email', 'contactPreference', 'phone'].includes(key))
      .every(key => body[key] === undefined || body[key] === '');
}

export function sourceContentType(path) {
  if (path.endsWith('.css')) return 'text/css; charset=utf-8';
  return path.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8';
}
export function syntheticChatDocument(src, origin) {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Synthetic chat QA</title><body><button id="outside">Outside chat</button><script src="${src}" data-tenant="qa-browser" data-api="${origin}"></script></body></html>`;
}
