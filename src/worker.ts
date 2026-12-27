import amqp, { type ConsumeMessage } from 'amqplib';
import crypto from 'crypto';
import { pool, redis } from './common';

const url=process.env.AMQP_URL||'amqp://localhost:5672';
const exchange='blinkut.events';
async function main(){
  let connection:any;
  while(!connection){try{connection=await amqp.connect(url)}catch{console.log('broker unavailable; retrying');await new Promise(r=>setTimeout(r,3000))}}
  const channel=await connection.createChannel(); await channel.prefetch(1); await channel.assertExchange(exchange,'topic',{durable:true});
  const publisher=await connection.createConfirmChannel(); await publisher.assertExchange(exchange,'topic',{durable:true});
    // Dead Letter Queue for messages that fail processing.
  await channel.assertQueue('blinkut.read-model.dlq', { durable: true });
  const queue=await channel.assertQueue('blinkut.read-model',{durable:true}); await channel.bindQueue(queue.queue,exchange,'inventory.*'); await channel.bindQueue(queue.queue,exchange,'order.*'); await channel.bindQueue(queue.queue,exchange,'checkout.payment_requested');
  // Outbox publisher: publish first, mark after broker confirms. Consumers dedupe by event id.
  let publishing=false;
  setInterval(async()=>{
    if(publishing)return;
    publishing=true;
    let c:any;
    try{
      c=await pool.connect();
      await c.query('BEGIN');
      const rows=await c.query('SELECT * FROM outbox WHERE published_at IS NULL ORDER BY id LIMIT 100 FOR UPDATE SKIP LOCKED');
      for(const row of rows.rows){
        const payload={event_id:Number(row.id),event_type:row.event_type,aggregate_key:row.aggregate_key,occurred_at:row.created_at,data:row.payload};
        publisher.publish(exchange,row.event_type,Buffer.from(JSON.stringify(payload)),{persistent:true,contentType:'application/json',messageId:String(row.id)});
      }
      // Confirm broker persistence before marking outbox rows published.
      await publisher.waitForConfirms();
      for(const row of rows.rows){
        await c.query('UPDATE outbox SET published_at=NOW() WHERE id=$1',[row.id]);
      }
      await c.query('COMMIT');
    }catch(e){if(c){try{await c.query('ROLLBACK')}catch{}} console.error('outbox publish failed',e)}finally{if(c)c.release();publishing=false}
  },500);
  // Saga timeout compensation: a pending payment that never calls back releases its stock hold.
  setInterval(async()=>{
    try{
      const stale=await pool.query(`UPDATE orders SET status='CANCELLED',updated_at=NOW() WHERE status='PENDING_PAYMENT' AND created_at<NOW()-INTERVAL '3 minutes' RETURNING id,reservation_id`);
      for(const order of stale.rows){
        const response=await fetch(`${process.env.INVENTORY_URL||'http://localhost:3002'}/internal/reservations/${order.reservation_id}/release`,{method:'POST',headers:{authorization:`Bearer ${process.env.INTERNAL_TOKEN||'change-me-in-production'}`}});
        await pool.query(`INSERT INTO outbox(aggregate_key,event_type,payload) VALUES($1,'order.failed',$2)`,[order.id,JSON.stringify({order_id:order.id,reason:'payment_timeout'})]);
        console.log(JSON.stringify({level:'warn',service:'notification-worker',order_id:order.id,compensation:'reservation_release',release_status:response.status}));
      }
    }catch(e){console.error('saga timeout sweep failed',e)}
  },15000);

    // Automatically expire abandoned inventory reservations.
  let expiring = false;

  setInterval(async () => {
    if (expiring) return;
    expiring = true;

    try {
      const result = await pool.query(`
        WITH expired_ids AS (
          SELECT id
          FROM reservations
          WHERE status = 'ACTIVE'
            AND expires_at <= NOW()
          ORDER BY expires_at
          LIMIT 500
          FOR UPDATE SKIP LOCKED
        ),
        expired AS (
          UPDATE reservations r
          SET status = 'EXPIRED'
          FROM expired_ids e
          WHERE r.id = e.id
          RETURNING r.store_id, r.product_id, r.qty
        ),
        totals AS (
          SELECT store_id, product_id, SUM(qty)::int AS qty
          FROM expired
          GROUP BY store_id, product_id
        ),
        restored AS (
          UPDATE products p
          SET stock_available = LEAST(
                p.stock_total,
                p.stock_available + t.qty
              ),
              version = p.version + 1,
              updated_at = NOW()
          FROM totals t
          WHERE p.store_id = t.store_id
            AND p.product_id = t.product_id
          RETURNING p.store_id, p.product_id
        ),
        events AS (
          INSERT INTO outbox (aggregate_key, event_type, payload)
          SELECT
            r.store_id || ':' || r.product_id,
            'inventory.expired',
            jsonb_build_object(
              'store_id', r.store_id,
              'product_id', r.product_id,
              'qty', t.qty
            )
          FROM restored r
          JOIN totals t USING (store_id, product_id)
          RETURNING id
        )
        SELECT COUNT(*)::int AS count FROM events
      `);

      if (result.rows[0].count > 0) {
        console.log(JSON.stringify({
          level: 'info',
          service: 'notification-worker',
          expired_reservations: result.rows[0].count
        }));
      }
    } catch (e) {
      console.error('reservation expiry sweep failed', e);
    } finally {
      expiring = false;
    }
  }, 15000);
  channel.consume(queue.queue, async (msg: ConsumeMessage | null) => {
    if(!msg)return;
    try{
      const event=JSON.parse(msg.content.toString());
      const already=await pool.query('SELECT 1 FROM processed_events WHERE event_id=$1',[event.event_id]);
      if(!already.rowCount){
        // Mock provider: delayed delivery and a reproducible 10% failure probability.
        if(event.event_type==='checkout.payment_requested'){
          await new Promise(r=>setTimeout(r,2000));
          const body=JSON.stringify({order_id:event.data.order_id,status:Math.random()<0.10?'FAILED':'SUCCEEDED'});
          const timestamp=String(Math.floor(Date.now()/1000));
          const signature=crypto.createHmac('sha256',process.env.PAYMENT_WEBHOOK_SECRET||'whsec_aiopen_r2_test').update(`${timestamp}.${body}`).digest('hex');
          const response=await fetch(`${process.env.CHECKOUT_URL||'http://localhost:3003'}/api/payments/webhook`,{method:'POST',headers:{'content-type':'application/json','X-Signature':`t=${timestamp},v1=${signature}`},body});
          if(!response.ok) throw new Error(`mock payment webhook failed: ${response.status}`);
        }
        if(event.event_type.startsWith('inventory.')&&event.data?.store_id&&event.data?.product_id){
          await pool.query(`INSERT INTO catalog_products(store_id,product_id,name,price_cents,stock_available,version,updated_at) SELECT store_id,product_id,name,price_cents,stock_available,version,updated_at FROM products WHERE store_id=$1 AND product_id=$2 ON CONFLICT(store_id,product_id) DO UPDATE SET name=EXCLUDED.name,price_cents=EXCLUDED.price_cents,stock_available=EXCLUDED.stock_available,version=EXCLUDED.version,updated_at=EXCLUDED.updated_at`,[event.data.store_id,event.data.product_id]);
        }
        if(event.data?.store_id){try{await redis.del(`catalog:${event.data.store_id}`)}catch{}}
        await pool.query('INSERT INTO processed_events(event_id) VALUES($1) ON CONFLICT DO NOTHING',[event.event_id]);
        console.log(JSON.stringify({level:'info',service:'notification-worker',event_id:event.event_id,event_type:event.event_type,aggregate_key:event.aggregate_key,message:'event processed'}));
      }
      channel.ack(msg);
        } catch (e) {
      console.error(JSON.stringify({
        level: 'error',
        service: 'notification-worker',
        message: 'consumer failed; moving message to DLQ',
        error: String(e)
      }));

      channel.sendToQueue(
        'blinkut.read-model.dlq',
        msg.content,
        {
          persistent: true,
          contentType: msg.properties.contentType,
          messageId: msg.properties.messageId,
          headers: msg.properties.headers
        }
      );

      channel.ack(msg);
    }
  });
  console.log('notification/read-model worker started');
}
main().catch(e=>{console.error(e);process.exit(1)});
