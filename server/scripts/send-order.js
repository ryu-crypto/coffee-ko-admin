// Simple script to POST a sample order to the backend
// Uses Node's built-in http/https modules for broad compatibility

const { URL } = require('url');
const http = require('http');
const https = require('https');

const BASE_URL = process.env.SERVER_URL || 'http://127.0.0.1:4001';
const endpoint = new URL('/api/orders', BASE_URL);

// Sample order payload similar to mobile app format
const body = {
  userId: 'mobile-sim-user',
  customerName: 'Test Customer',
  items: [
    { name: 'Americano', quantity: 2, temperature: 'Hot', product_id: 'p1', price: 120 },
    { name: 'Latte', quantity: 1, temperature: 'Cold', product_id: 'p2', price: 150 },
  ],
  total_price: 390,
};

const payload = JSON.stringify(body);

const isHttps = endpoint.protocol === 'https:';
const client = isHttps ? https : http;

const options = {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload),
  },
};

const req = client.request(endpoint, options, (res) => {
  let data = '';
  res.on('data', (chunk) => (data += chunk));
  res.on('end', () => {
    console.log('Status:', res.statusCode);
    try {
      const parsed = JSON.parse(data);
      console.log('Response:', parsed);
    } catch (e) {
      console.log('Raw response:', data);
    }
  });
});

req.on('error', (err) => {
  console.error('Failed to send order:', err.message);
  process.exitCode = 1;
});

req.write(payload);
req.end();