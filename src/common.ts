import 'dotenv/config';
import express, { Request, Response, NextFunction } from 'express';
import { Pool, PoolClient } from 'pg';
import Redis from 'ioredis';
import { Counter, Histogram, Registry, collectDefaultMetrics } from 'prom-client';
import crypto from 'crypto';

export const pool = new Pool({ connectionString: process.env.DATABASE_URL || 'postgres://blinkut:blinkut@localhost:5432/blinkut' });
export const redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6379', { lazyConnect: true, maxRetriesPerRequest: 1 });
export const registry = new Registry();
collectDefaultMetrics({ register: registry });
export const requests = new Counter({ name: 'http_requests_total', help: 'HTTP requests', labelNames: ['service','method','route','status'], registers: [registry] });
export const latency = new Histogram({ name: 'http_request_duration_seconds', help: 'HTTP request duration', labelNames: ['service','route'], registers: [registry] });

export function appFor(service: string) {
  const app = express();
  app.use((req: Request, res: Response, next: NextFunction) => {
    const started = Date.now();
    const correlationId = String(req.header('x-correlation-id') || crypto.randomUUID());
    res.setHeader('x-correlation-id', correlationId);
    (req as any).correlationId = correlationId;
    (req as any).serviceName = service;
    res.on('finish', () => {
      requests.labels(service, req.method, req.route?.path || req.path, String(res.statusCode)).inc();
      latency.labels(service, req.route?.path || req.path).observe((Date.now()-started)/1000);
      console.log(JSON.stringify({ level:'info', service, correlationId, method:req.method, path:req.path, status:res.statusCode, duration_ms:Date.now()-started }));
    });
    next();
  });
  // JSON rawBody is retained because webhook HMAC must use the exact bytes sent by provider.
  app.use(express.json({ verify: (req: any, _res, buf) => { req.rawBody = Buffer.from(buf); } }));
  app.get('/health', (_req,res) => res.json({ ok:true, service }));
  app.get('/metrics', async (_req,res) => { res.set('Content-Type', registry.contentType); res.end(await registry.metrics()); });
  return app;
}
export function internalAuth(req: Request, res: Response, next: NextFunction) {
  const expected = process.env.INTERNAL_TOKEN || 'change-me-in-production';
  if (req.header('authorization') !== `Bearer ${expected}`) return res.status(401).json({ error:'unauthorized' });
  next();
}
export async function clientAuth(req: Request, res: Response, next: NextFunction) {
  // Evaluation tokens are persisted by /api/eval/setup; do not trust a token prefix alone.
  const token = req.header('authorization')?.replace(/^Bearer\s+/i,'');
  if (!token || !token.startsWith('eval_')) return res.status(401).json({ error:'unauthorized' });
  try { const found=await pool.query('SELECT 1 FROM eval_tokens WHERE token=$1',[token]); if(!found.rowCount) return res.status(401).json({error:'unauthorized'}); next(); }
  catch(e){ next(e); }
}
export function errorHandler(err: any, req: Request, res: Response, _next: NextFunction) {
  const message = String(err?.message || 'unknown error');

  const isValidationError = err?.name === 'ZodError';
  const isBadRequest = isValidationError || err?.status === 400 || err?.statusCode === 400;
  const status = isBadRequest ? 400 : 500;

  console.error(JSON.stringify({
    level: 'error',
    service: (req as any).serviceName,
    correlationId: (req as any).correlationId,
    message,
    stack: err?.stack
  }));

  if (status === 500) {
    pool.query(
      'INSERT INTO ops_errors(service,correlation_id,message) VALUES($1,$2,$3)',
      [(req as any).serviceName || 'unknown', (req as any).correlationId || null, message]
    ).catch(() => {});
  }

  res.status(status).json({
    error: isValidationError ? 'validation_error' : status === 400 ? 'bad_request' : 'internal_error',
    ...(isValidationError ? { details: err.issues } : {}),
    correlation_id: (req as any).correlationId
  });
}
export async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try { await client.query('BEGIN'); const value = await fn(client); await client.query('COMMIT'); return value; }
  catch (e) { await client.query('ROLLBACK'); throw e; }
  finally { client.release(); }
}
export async function enqueue(client: PoolClient, aggregateKey: string, type: string, payload: object) {
  await client.query('INSERT INTO outbox(aggregate_key,event_type,payload) VALUES($1,$2,$3)', [aggregateKey,type,JSON.stringify(payload)]);
}
export function signWebhook(timestamp: string, rawBody: Buffer, secret: string) {
  return crypto.createHmac('sha256',secret).update(`${timestamp}.${rawBody.toString('utf8')}`).digest('hex');
}
export function safeEqual(a: string, b: string) {
  const aa=Buffer.from(a), bb=Buffer.from(b); return aa.length===bb.length && crypto.timingSafeEqual(aa,bb);
}
