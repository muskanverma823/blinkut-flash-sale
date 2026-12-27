
import amqp from 'amqplib';
import { pool } from './common';

async function main() {
  const connection = await amqp.connect(
    process.env.AMQP_URL || 'amqp://localhost:5672'
  );
  const channel = await connection.createConfirmChannel();

  try {
    await channel.assertExchange('blinkut.events', 'topic', {
      durable: true
    });

    // Usage: npm run replay -- --dlq
    if (process.argv.includes('--dlq')) {
      const queue = 'blinkut.read-model.dlq';
      await channel.assertQueue(queue, { durable: true });

      let replayed = 0;
      const maxMessages = 100;

      while (replayed < maxMessages) {
        const msg = await channel.get(queue, { noAck: false });
        if (!msg) break;

        try {
          const event = JSON.parse(msg.content.toString());

          if (!event.event_id || !event.event_type || !event.data) {
            throw new Error('Invalid DLQ event envelope');
          }

          await pool.query(
            'DELETE FROM processed_events WHERE event_id = $1',
            [event.event_id]
          );

          channel.publish(
            'blinkut.events',
            event.event_type,
            msg.content,
            {
              persistent: true,
              contentType: 'application/json',
              messageId: String(event.event_id)
            }
          );

          await channel.waitForConfirms();
          channel.ack(msg);
          replayed++;
        } catch (error) {
          // Keep invalid or unpublishable messages in the DLQ.
          channel.nack(msg, false, true);
          throw error;
        }
      }

      console.log(`DLQ replay completed: ${replayed} messages`);
      return;
    }

    // Existing inventory projection rebuild.
    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const events = await client.query(`
        SELECT id, aggregate_key, event_type, payload, created_at
        FROM outbox
        WHERE event_type LIKE 'inventory.%'
        ORDER BY id
      `);

      await client.query('TRUNCATE catalog_products');

      if (events.rowCount) {
        await client.query(
          `DELETE FROM processed_events
           WHERE event_id = ANY($1::bigint[])`,
          [events.rows.map((r: any) => r.id)]
        );
      }

      await client.query('COMMIT');

      for (const row of events.rows) {
        const envelope = {
          event_id: Number(row.id),
          event_type: row.event_type,
          aggregate_key: row.aggregate_key,
          occurred_at: row.created_at,
          data: row.payload
        };

        channel.publish(
          'blinkut.events',
          row.event_type,
          Buffer.from(JSON.stringify(envelope)),
          {
            persistent: true,
            contentType: 'application/json',
            messageId: String(row.id)
          }
        );
      }

      await channel.waitForConfirms();
      console.log(`Replayed ${events.rowCount} inventory events.`);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  } finally {
    await channel.close();
    await connection.close();
    await pool.end();
  }
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
