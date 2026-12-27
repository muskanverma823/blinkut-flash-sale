import amqp from 'amqplib';
import { pool } from './common';
async function main(){
  const connection=await amqp.connect(process.env.AMQP_URL||'amqp://localhost:5672');
  const channel=await connection.createConfirmChannel();
  await channel.assertExchange('blinkut.events','topic',{durable:true});
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const events=await client.query(`SELECT id,aggregate_key,event_type,payload,created_at FROM outbox WHERE event_type LIKE 'inventory.%' ORDER BY id`);
    await client.query('TRUNCATE catalog_products');
    if(events.rowCount){
      await client.query(`DELETE FROM processed_events WHERE event_id = ANY($1::bigint[])`,[events.rows.map((r:any)=>r.id)]);
    }
    await client.query('COMMIT');
    for(const row of events.rows){
      const envelope={event_id:Number(row.id),event_type:row.event_type,aggregate_key:row.aggregate_key,occurred_at:row.created_at,data:row.payload};
      channel.publish('blinkut.events',row.event_type,Buffer.from(JSON.stringify(envelope)),{persistent:true,contentType:'application/json',messageId:String(row.id)});
    }
    await channel.waitForConfirms();
    console.log(`Replayed ${events.rowCount} inventory events. Ensure the worker is running to rebuild catalog_products.`);
  }catch(e){await client.query('ROLLBACK');throw e}
  finally{client.release();await channel.close();await connection.close();await pool.end()}
}
main().catch(e=>{console.error(e);process.exit(1)});
