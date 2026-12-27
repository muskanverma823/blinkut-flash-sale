// Black-box concurrency test. Start Docker Compose first, then run:
// node tests/inventory-concurrency.test.js
const base = process.env.INVENTORY_URL || 'http://localhost:3002';
const storeId = `race-store-${Date.now()}`;
const productId = 'race-sku';
const stock = 25;
const attempts = 80;

(async () => {
  const seedResponse = await fetch(`${base}/api/eval/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ store_id: storeId, product_id: productId, stock, users: attempts })
  });
  if (!seedResponse.ok) throw new Error(`eval setup failed: ${seedResponse.status} ${await seedResponse.text()}`);
  const { users } = await seedResponse.json();

  const results = await Promise.all(users.map((user, index) => fetch(`${base}/api/cart/reserve`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${user.token}`,
      'Idempotency-Key': `${storeId}-${index}`
    },
    body: JSON.stringify({ store_id: storeId, product_id: productId, qty: 1 })
  })));

  const successes = results.filter(response => response.status === 201).length;
  const soldOut = results.filter(response => response.status === 409).length;
  const rateLimited = results.filter(response => response.status === 429).length;
  const unexpected = results.filter(response => ![201, 409, 429].includes(response.status));

  const verifyResponse = await fetch(`${base}/api/eval/verify?store_id=${encodeURIComponent(storeId)}&product_id=${encodeURIComponent(productId)}`);
  if (!verifyResponse.ok) throw new Error(`verification failed: ${verifyResponse.status} ${await verifyResponse.text()}`);
  const verification = await verifyResponse.json();

  const report = { attempts, stock, successes, soldOut, rateLimited, unexpectedStatuses: unexpected.length, verification };
  console.log(JSON.stringify(report, null, 2));

  if (unexpected.length) throw new Error(`Unexpected HTTP status: ${unexpected[0].status}`);
  if (successes > stock) throw new Error('OVERSELL DETECTED: successful reservations exceed seeded stock');
  if (verification.stock_available < 0 || verification.oversell_count > 0) throw new Error('OVERSELL DETECTED by inventory verification endpoint');
  if (verification.stock_available + verification.consumed !== stock) throw new Error('Inventory accounting mismatch');
  console.log('PASS: successful reservations never exceeded available stock.');
})().catch(error => { console.error(error); process.exit(1); });
