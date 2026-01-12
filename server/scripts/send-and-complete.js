// Post a Fruit Tea + Hotdog Sandwich order, then mark it completed
// Uses Node's http/https so it works well in most environments

const { URL } = require('url');
const http = require('http');
const https = require('https');

const BASE_URL = process.env.SERVER_URL || 'http://127.0.0.1:4001';

function requestJson(method, urlStr, bodyObj) {
  return new Promise((resolve, reject) => {
    try {
      const endpoint = new URL(urlStr, BASE_URL);
      const isHttps = endpoint.protocol === 'https:';
      const client = isHttps ? https : http;
      const payload = bodyObj ? JSON.stringify(bodyObj) : '';
      const opts = {
        method,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload)
        }
      };
      const req = client.request(endpoint, opts, (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          try {
            const parsed = data ? JSON.parse(data) : {};
            resolve({ status: res.statusCode, data: parsed, raw: data });
          } catch (_) {
            // Fallback: return raw body even if JSON parse fails
            resolve({ status: res.statusCode, data: {}, raw: data });
          }
        });
      });
      req.setTimeout(15000, () => { try { req.destroy(new Error('Request timed out')); } catch (_) {} });
      req.on('error', (err) => {
        // Surface a structured error so caller can decide next steps
        reject(err);
      });
      if (payload) req.write(payload);
      req.end();
    } catch (e) {
      reject(e);
    }
  });
}

async function main() {
  // 1) Create order with Fruit Tea + Hotdog Sandwich
  const order = {
    userId: 'mobile-sim-user',
    customerName: 'Walk-in Customer',
    items: [
      { name: 'Fruit Tea', quantity: 1, price: 120 },
      { name: 'Hotdog Sandwich', quantity: 1, price: 85 }
    ]
  };
  const createRes = await requestJson('POST', '/api/orders', order);
  console.log('[create] status:', createRes.status);
  console.log('[create] body:', createRes.raw || createRes.data);
  // Try to extract orderId from parsed JSON or raw string
  let orderId = createRes?.data?.orderId;
  if (!orderId && typeof createRes.raw === 'string') {
    const m = createRes.raw.match(/"orderId"\s*:\s*"?([A-Za-z0-9_\-]+)"?/);
    if (m && m[1]) orderId = m[1];
  }
  if (!orderId) throw new Error('OrderId missing from create response');

  // 2) Mark order completed to trigger ingredient deductions
  const completeRes = await requestJson('POST', `/api/orders/${orderId}/complete`, {});
  console.log('[complete] status:', completeRes.status);
  console.log('[complete] body:', completeRes.raw || completeRes.data);

  // 3) Surface a concise summary
  const summary = {
    orderId,
    createdStatus: createRes.status,
    completedStatus: completeRes.status,
    ingredientsDeducted: !!(completeRes?.data?.ingredientsDeducted),
    warnings: completeRes?.data?.warnings || []
  };
  console.log('[summary]', summary);
}

main().catch((e) => {
  console.error('send-and-complete failed:', e?.message || e);
  process.exitCode = 1;
});

