import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Gauge } from 'k6/metrics';
export const oversellCount=new Gauge('oversell_count');
export const reserveSuccesses=new Counter('reserve_successes');
export const options={stages:[{duration:'20s',target:100},{duration:'40s',target:500},{duration:'20s',target:0}],thresholds:{http_req_failed:['rate<0.05'],http_req_duration:['p(95)<1000'],'oversell_count':['max==0']}};
const base=__ENV.INVENTORY_URL||'http://localhost:3002';
const store=__ENV.STORE_ID||'load-store', product=__ENV.PRODUCT_ID||'load-product', stock=100;
export function setup(){
  const r=http.post(`${base}/api/eval/setup`,JSON.stringify({store_id:store,product_id:product,stock,users:1000}),{headers:{'Content-Type':'application/json'}});
  check(r,{ 'eval setup enabled':x=>x.status===200 });
  return {users:r.json().users,stock};
}
export default function(data){
  const r=http.post(`${base}/api/cart/reserve`,JSON.stringify({store_id:store,product_id:product,qty:1}),{headers:{'Content-Type':'application/json','Authorization':`Bearer ${data.users[(__VU-1)%data.users.length].token}`}});
  check(r,{ 'reserve is accepted or sold out or throttled':x=>[201,409,429].includes(x.status) });
  if(r.status===201)reserveSuccesses.add(1);
  sleep(1);
}
export function teardown(data){
  const r=http.get(`${base}/api/eval/verify?store_id=${store}&product_id=${product}`);
  check(r,{ 'inventory has zero oversell':x=>x.status===200&&x.json().oversell_count===0 });
  if(r.status===200)oversellCount.add(r.json().oversell_count);
  console.log(`FLASH_SALE_RESULT ${JSON.stringify({stock:data.stock,...r.json()})}`);
}
