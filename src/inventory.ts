import { randomUUID } from 'crypto';
import { z } from 'zod';
import { appFor, pool, redis, withTransaction, enqueue, clientAuth, internalAuth, errorHandler } from './common';
const app=appFor('inventory');
const ttl=Number(process.env.RESERVATION_TTL_SECONDS || 120);
// Simple per-client admission control. A Redis-backed limiter can replace this map when horizontally scaled.

// Redis-backed distributed rate limiter with atomic fixed-window counting.
const rateLimitScript = `
  local count = redis.call('INCR', KEYS[1])
  if count == 1 then
    redis.call('PEXPIRE', KEYS[1], ARGV[1])
  end
  local ttl = redis.call('PTTL', KEYS[1])
  return {count, ttl}
`;

app.use('/api/cart/reserve', async (req, res, next) => {
  try {
    const identity = req.header('authorization') || req.ip || 'unknown';
    const limit = Number(process.env.RATE_LIMIT_PER_MINUTE || 120);
    const key = `rate-limit:reserve:${identity}`;

    const result = await redis.eval(
      rateLimitScript,
      1,
      key,
      '60000'
    ) as [number, number];

    const count = Number(result[0]);
    const ttl = Number(result[1]);

    if (count > limit) {
      const retry = Math.max(1, Math.ceil(ttl / 1000));
      res.setHeader('Retry-After', String(retry));
      return res.status(429).json({
        error: 'rate_limited',
        retry_after_seconds: retry
      });
    }

    next();
  } catch (error) {
    console.error('Redis rate limiter unavailable:', error);
    return res.status(503).json({
      error: 'admission_control_unavailable',
      message: 'Please retry shortly'
    });
  }
});


// Evaluation hook: disabled by default in production unless explicitly enabled.
app.post('/api/eval/setup', async (req,res,next)=>{
  try {
    if (process.env.EVAL_ENABLED !== 'true') return res.status(404).json({error:'not_found'});
    const input=z.object({store_id:z.string().min(1),product_id:z.string().min(1),stock:z.number().int().nonnegative(),users:z.number().int().positive().max(1000)}).parse(req.body);
    await pool.query(`UPDATE reservations SET status='RELEASED' WHERE store_id=$1 AND product_id=$2 AND status IN ('ACTIVE','CONFIRMED')`,[input.store_id,input.product_id]);
    await pool.query(`INSERT INTO products(store_id,product_id,stock_total,stock_available) VALUES($1,$2,$3,$3) ON CONFLICT(store_id,product_id) DO UPDATE SET stock_total=$3,stock_available=$3,version=products.version+1,updated_at=NOW()`,[input.store_id,input.product_id,input.stock]);
    await pool.query(`INSERT INTO catalog_products(store_id,product_id,name,price_cents,stock_available,version,updated_at) SELECT store_id,product_id,name,price_cents,stock_available,version,updated_at FROM products WHERE store_id=$1 AND product_id=$2 ON CONFLICT(store_id,product_id) DO UPDATE SET stock_available=EXCLUDED.stock_available,version=EXCLUDED.version,updated_at=EXCLUDED.updated_at`,[input.store_id,input.product_id]);
    const users=Array.from({length:input.users},(_,i)=>({id:`eval-user-${i+1}`,token:`eval_${randomUUID().replace(/-/g,'')}`}));
    for(const user of users) await pool.query('INSERT INTO eval_tokens(token,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[user.token,user.id]);
    res.json({users});
  } catch(e){next(e)}
});

app.get('/api/eval/verify',async(req,res,next)=>{
  try{
    if(process.env.EVAL_ENABLED!=='true') return res.status(404).json({error:'not_found'});
    const store=String(req.query.store_id||''), product=String(req.query.product_id||'');
    const result=await pool.query(`SELECT p.stock_total,p.stock_available,COALESCE(SUM(r.qty) FILTER (WHERE r.status IN ('ACTIVE','CONFIRMED')),0)::int AS consumed FROM products p LEFT JOIN reservations r USING(store_id,product_id) WHERE p.store_id=$1 AND p.product_id=$2 GROUP BY p.store_id,p.product_id`,[store,product]);
    if(!result.rowCount)return res.status(404).json({error:'product_not_found'});
    const row=result.rows[0], oversell_count=Math.max(0,Number(row.consumed)-Number(row.stock_total));
    res.json({stock_total:Number(row.stock_total),stock_available:Number(row.stock_available),consumed:Number(row.consumed),oversell_count});
  }catch(e){next(e)}
});

app.post('/api/cart/reserve', clientAuth, async (req,res,next)=>{
  try {
    const body=z.object({store_id:z.string().min(1),product_id:z.string().min(1),qty:z.number().int().positive().max(100)}).parse(req.body);
    const reservation=await withTransaction(async c=>{
      const idem=req.header('Idempotency-Key');
      if(idem){const prior=await c.query('SELECT id FROM reservations WHERE idempotency_key=$1',[idem]); if(prior.rowCount) return prior.rows[0].id;}
      // Expire old holds before attempting the atomic decrement.
      const expired=await c.query(`UPDATE reservations SET status='EXPIRED' WHERE store_id=$1 AND product_id=$2 AND status='ACTIVE' AND expires_at<=NOW() RETURNING qty`,[body.store_id,body.product_id]);
      if(expired.rowCount){const release=expired.rows.reduce((n,r)=>n+Number(r.qty),0); await c.query(`UPDATE products SET stock_available=LEAST(stock_total,stock_available+$3),version=version+1,updated_at=NOW() WHERE store_id=$1 AND product_id=$2`,[body.store_id,body.product_id,release]);}
      const updated=await c.query(`UPDATE products SET stock_available=stock_available-$3,version=version+1,updated_at=NOW() WHERE store_id=$1 AND product_id=$2 AND stock_available >= $3 RETURNING stock_available,version`,[body.store_id,body.product_id,body.qty]);
      if(!updated.rowCount) return null;
      const id=randomUUID();
      await c.query(`INSERT INTO reservations(id,store_id,product_id,qty,status,expires_at,idempotency_key) VALUES($1,$2,$3,$4,'ACTIVE',NOW()+($5 * INTERVAL '1 second'),$6)`,[id,body.store_id,body.product_id,body.qty,ttl,req.header('Idempotency-Key')||null]);
      await enqueue(c,`${body.store_id}:${body.product_id}`,'inventory.reserved',{reservation_id:id,...body,expires_in_seconds:ttl,version:updated.rows[0].version});
      return id;
    });
    if(!reservation) return res.status(409).json({error:'sold_out'});
    res.status(201).json({reservation_id:reservation});
  }catch(e){next(e)}
});

app.post('/internal/reservations/:id/confirm',internalAuth,async(req,res,next)=>{
  try{
    const result=await withTransaction(async c=>{
      const r=await c.query(`SELECT * FROM reservations WHERE id=$1 FOR UPDATE`,[req.params.id]);
      if(!r.rowCount) return 'NOT_FOUND';
      if(r.rows[0].status==='CONFIRMED') return 'CONFIRMED';
      if(r.rows[0].status!=='ACTIVE'||new Date(r.rows[0].expires_at)<=new Date()) return 'EXPIRED';
      await c.query(`UPDATE reservations SET status='CONFIRMED' WHERE id=$1`,[req.params.id]);
      await enqueue(c,`${r.rows[0].store_id}:${r.rows[0].product_id}`,'inventory.confirmed',{reservation_id:req.params.id,store_id:r.rows[0].store_id,product_id:r.rows[0].product_id,qty:r.rows[0].qty});
      return 'CONFIRMED';
    });
    if(result==='NOT_FOUND') return res.status(404).json({error:'reservation_not_found'});
    if(result==='EXPIRED') return res.status(409).json({error:'reservation_expired'});
    res.json({status:result});
  }catch(e){next(e)}
});
app.post('/internal/reservations/:id/release',internalAuth,async(req,res,next)=>{
  try{
    const released=await withTransaction(async c=>{
      const r=await c.query(`SELECT * FROM reservations WHERE id=$1 FOR UPDATE`,[req.params.id]);
      if(!r.rowCount || r.rows[0].status!=='ACTIVE') return false;
      await c.query(`UPDATE reservations SET status='RELEASED' WHERE id=$1`,[req.params.id]);
      await c.query(`UPDATE products SET stock_available=LEAST(stock_total,stock_available+$3),version=version+1,updated_at=NOW() WHERE store_id=$1 AND product_id=$2`,[r.rows[0].store_id,r.rows[0].product_id,r.rows[0].qty]);
      await enqueue(c,`${r.rows[0].store_id}:${r.rows[0].product_id}`,'inventory.released',{reservation_id:req.params.id,store_id:r.rows[0].store_id,product_id:r.rows[0].product_id,qty:r.rows[0].qty});
      return true;
    });
    res.json({released});
  }catch(e){next(e)}
});
app.use(errorHandler);
app.listen(Number(process.env.PORT||process.env.INVENTORY_PORT||3002),()=>console.log('inventory listening'));
