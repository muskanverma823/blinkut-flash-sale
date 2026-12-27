import { appFor, pool, redis, errorHandler } from './common';
const app=appFor('catalog');
app.get('/api/stores/:storeId/products',async(req,res,next)=>{
  try{
    const key=`catalog:${req.params.storeId}`;
    try { const cached=await redis.get(key); if(cached) return res.json(JSON.parse(cached)); } catch {}
    try {
      const result=await pool.query(`SELECT store_id,product_id,name,price_cents,stock_available,version,updated_at FROM catalog_products WHERE store_id=$1 ORDER BY product_id`,[req.params.storeId]);
      const response={store_id:req.params.storeId,products:result.rows};
      try { await redis.set(key,JSON.stringify(response),'EX',2); await redis.set(`${key}:stale`,JSON.stringify(response),'EX',60); } catch {}
      return res.json(response);
    } catch(dbError) {
      // Serve a bounded stale snapshot rather than coupling catalog availability to inventory latency.
      try { const stale=await redis.get(`${key}:stale`); if(stale) return res.setHeader('x-catalog-stale','true').json(JSON.parse(stale)); } catch {}
      throw dbError;
    }
  }catch(e){next(e)}
});
app.use(errorHandler);
app.listen(Number(process.env.PORT||process.env.CATALOG_PORT||3001),()=>console.log('catalog listening'));
