import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Gauge } from 'k6/metrics';

export const oversellCount = new Gauge('oversell_count');
export const reserveSuccesses = new Counter('reserve_successes');

export const options = {
  vus: 5,
  duration: '20s',
  thresholds: {
    http_req_failed: ['rate<0.05'],
    http_req_duration: ['p(95)<2000'],
    oversell_count: ['value==0']
  }
};

const base = __ENV.INVENTORY_URL;
const store = 'load-store-safe';
const product = 'load-product-safe';
const stock = 10;

export function setup() {
  const r = http.post(
    `${base}/api/eval/setup`,
    JSON.stringify({
      store_id: store,
      product_id: product,
      stock,
      users: 5
    }),
    { headers: { 'Content-Type': 'application/json' } }
  );

  check(r, { 'eval setup successful': x => x.status === 200 });

  if (r.status !== 200) {
    throw new Error(`Eval setup failed: ${r.status} ${r.body}`);
  }

  return { users: r.json().users, stock };
}

export default function(data) {
  const user = data.users[(__VU - 1) % data.users.length];

  const r = http.post(
    `${base}/api/cart/reserve`,
    JSON.stringify({
      store_id: store,
      product_id: product,
      qty: 1
    }),
    {
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${user.token}`
      }
    }
  );

  check(r, {
    'reserve accepted, sold out or throttled': x =>
      [201, 409, 429].includes(x.status)
  });

  if (r.status === 201) reserveSuccesses.add(1);
  sleep(1);
}

export function teardown(data) {
  const r = http.get(
    `${base}/api/eval/verify?store_id=${store}&product_id=${product}`
  );

  check(r, {
    'inventory has zero oversell': x =>
      x.status === 200 && x.json().oversell_count === 0
  });

  if (r.status === 200) {
    oversellCount.add(r.json().oversell_count);
    console.log(`FLASH_SALE_RESULT ${JSON.stringify({
      stock: data.stock,
      ...r.json()
    })}`);
  } else {
    console.log(`VERIFY_FAILED status=${r.status} body=${r.body}`);
  }
}

