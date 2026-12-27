import { randomUUID } from 'crypto';
import { z } from 'zod';
import { appFor, pool, withTransaction, enqueue, internalAuth, signWebhook, safeEqual, errorHandler } from './common';
const app=appFor('checkout');
const inventoryUrl=process.env.INVENTORY_URL||'http://localhost:3002';
const token=process.env.INTERNAL_TOKEN||'change-me-in-production';
const secret=process.env.PAYMENT_WEBHOOK_SECRET||'whsec_aiopen_r2_test';

app.post('/api/checkout',async(req,res,next)=>{
  try{
    const key=req.header('Idempotency-Key'); if(!key) return res.status(400).json({error:'idempotency_key_required'});
    const body=z.object({reservation_id:z.string().uuid()}).parse(req.body);
    const existing=await pool.query(`SELECT * FROM orders WHERE idempotency_key=$1`,[key]);
    if(existing.rowCount) return res.json({id:existing.rows[0].id,status:existing.rows[0].status});
    const created=await withTransaction(async c=>{
      const r=await c.query(`SELECT r.*,p.price_cents FROM reservations r JOIN products p USING(store_id,product_id) WHERE r.id=$1 FOR UPDATE`,[body.reservation_id]);
      if(!r.rowCount||r.rows[0].status!=='ACTIVE'||new Date(r.rows[0].expires_at)<=new Date()) return null;
      const orderId=randomUUID(), paymentId=randomUUID(), amount=Number(r.rows[0].price_cents)*Number(r.rows[0].qty);
      await c.query(`INSERT INTO orders(id,reservation_id,idempotency_key,status,amount_cents) VALUES($1,$2,$3,'PENDING_PAYMENT',$4)`,[orderId,body.reservation_id,key,amount]);
      await c.query(`INSERT INTO payments(id,order_id,status) VALUES($1,$2,'PENDING')`,[paymentId,orderId]);
      await enqueue(c,orderId,'checkout.payment_requested',{order_id:orderId,payment_id:paymentId,amount_cents:amount});
      return {id:orderId,status:'PENDING_PAYMENT'};
    });
    if(!created) return res.status(409).json({error:'reservation_invalid_or_expired'});
    res.status(202).json(created);
  }catch(e:any){ if(e.code==='23505'&&req.header('Idempotency-Key')){const r=await pool.query('SELECT * FROM orders WHERE idempotency_key=$1',[req.header('Idempotency-Key')]); if(r.rowCount) return res.json({id:r.rows[0].id,status:r.rows[0].status}); const byReservation=await pool.query('SELECT * FROM orders WHERE reservation_id=$1',[req.body?.reservation_id]); if(byReservation.rowCount) return res.status(409).json({error:'reservation_already_checked_out',order_id:byReservation.rows[0].id});} next(e); }
});

app.post('/api/payments/webhook',async(req,res,next)=>{
  try{
    const header=req.header('X-Signature')||'';
    const match=/^t=(\d+),v1=([a-f0-9]{64})$/.exec(header);
    if(!match) return res.status(401).json({error:'invalid_signature'});
    const timestamp=Number(match[1]);
    if(Math.abs(Date.now()/1000-timestamp)>300) return res.status(401).json({error:'stale_signature'});
    const expected=signWebhook(match[1],(req as any).rawBody||Buffer.from(''),secret);
    if(!safeEqual(expected,match[2])) return res.status(401).json({error:'invalid_signature'});
    const event=z.object({order_id:z.string().uuid(),status:z.enum(['SUCCEEDED','FAILED'])}).parse(req.body);
    const order=await pool.query('SELECT * FROM orders WHERE id=$1',[event.order_id]);
    if(!order.rowCount) return res.status(404).json({error:'order_not_found'});
    if(order.rows[0].status==='CONFIRMED'||order.rows[0].status==='FAILED') return res.json({received:true,idempotent:true});
    if(event.status==='SUCCEEDED'){
      const response=await fetch(`${inventoryUrl}/internal/reservations/${order.rows[0].reservation_id}/confirm`,{method:'POST',headers:{authorization:`Bearer ${token}`}});
      if(!response.ok){await pool.query(`UPDATE orders SET status='CANCELLED',updated_at=NOW() WHERE id=$1`,[event.order_id]); await fetch(`${inventoryUrl}/internal/reservations/${order.rows[0].reservation_id}/release`,{method:'POST',headers:{authorization:`Bearer ${token}`}}); return res.status(409).json({error:'reservation_confirmation_failed'});}
      await withTransaction(async c=>{await c.query(`UPDATE payments SET status='SUCCEEDED' WHERE order_id=$1`,[event.order_id]); await c.query(`UPDATE orders SET status='CONFIRMED',updated_at=NOW() WHERE id=$1`,[event.order_id]); await enqueue(c,event.order_id,'order.confirmed',{order_id:event.order_id});});
    }else{
      await withTransaction(async c=>{await c.query(`UPDATE payments SET status='FAILED' WHERE order_id=$1`,[event.order_id]); await c.query(`UPDATE orders SET status='FAILED',updated_at=NOW() WHERE id=$1`,[event.order_id]); await enqueue(c,event.order_id,'order.failed',{order_id:event.order_id});});
      await fetch(`${inventoryUrl}/internal/reservations/${order.rows[0].reservation_id}/release`,{method:'POST',headers:{authorization:`Bearer ${token}`}});
    }
    res.json({received:true});
  }catch(e){next(e)}
});
app.get('/api/orders/:id',async(req,res,next)=>{
  try{const r=await pool.query('SELECT id,status,amount_cents,created_at FROM orders WHERE id=$1',[req.params.id]); if(!r.rowCount)return res.status(404).json({error:'order_not_found'}); res.json(r.rows[0]);}catch(e){next(e)}
});
app.use(errorHandler);
app.listen(Number(process.env.PORT||process.env.CHECKOUT_PORT||3003),()=>console.log('checkout listening'));
