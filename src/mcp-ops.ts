import readline from 'readline';
import { pool } from './common';

// Minimal MCP stdio server. An AI client (Cursor/Claude Desktop) can call this tool to investigate incidents.
const rl=readline.createInterface({input:process.stdin,crlfDelay:Infinity});
function send(message:object){process.stdout.write(JSON.stringify(message)+'\n')}
async function diagnose(minutes:number){
  const window=Math.min(60,Math.max(1,minutes));
  const [errors,orders,metrics]=await Promise.all([
    pool.query(`SELECT service,COUNT(*)::int AS errors,MAX(created_at) AS latest_error,ARRAY_AGG(DISTINCT message) AS messages FROM ops_errors WHERE created_at>NOW()-($1 * INTERVAL '1 minute') GROUP BY service ORDER BY errors DESC`,[window]),
    pool.query(`SELECT status,COUNT(*)::int AS count FROM orders WHERE updated_at>NOW()-($1 * INTERVAL '1 minute') GROUP BY status`,[window]),
    fetch(`${process.env.PROMETHEUS_URL||'http://localhost:9090'}/api/v1/query?query=${encodeURIComponent('sum by (service) (rate(http_requests_total{status=~"5.."}[5m]))')}`).then(r=>r.json()).catch(()=>null)
  ]);
  const failed=orders.rows.find((r:any)=>r.status==='FAILED')?.count||0;
  const summary={window_minutes:window,service_errors:errors.rows,order_statuses:orders.rows,prometheus_5xx_rate:metrics?.data?.result||[],likely_causes:[] as string[]};
  if(failed>0)summary.likely_causes.push(`${failed} payment/order failures occurred in the selected window; inspect webhook/provider failures and reservation expiry.`);
  if(errors.rows.length)summary.likely_causes.push(`Unhandled service errors were persisted for ${errors.rows.map((r:any)=>r.service).join(', ')}; correlate using the correlation_id and message fields.`);
  if(!errors.rows.length&&!failed)summary.likely_causes.push('No persisted application exceptions or failed orders were found in this window. Check rate-limit responses, broker queue depth, DB latency, and traffic volume.');
  return summary;
}
rl.on('line',async line=>{
  try{
    const msg=JSON.parse(line);
    if(msg.method==='initialize')send({jsonrpc:'2.0',id:msg.id,result:{protocolVersion:msg.params?.protocolVersion||'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'blinkut-ops-copilot',version:'1.0.0'}}});
    else if(msg.method==='notifications/initialized'){}
    else if(msg.method==='tools/list')send({jsonrpc:'2.0',id:msg.id,result:{tools:[{name:'diagnose_checkout_spike',description:'Investigate checkout errors using persisted structured error logs, order outcomes, and Prometheus 5xx metrics.',inputSchema:{type:'object',properties:{minutes:{type:'integer',minimum:1,maximum:60,description:'Lookback window in minutes'}},required:[]}}]}});
    else if(msg.method==='tools/call'&&msg.params?.name==='diagnose_checkout_spike'){
      const result=await diagnose(Number(msg.params.arguments?.minutes||5));
      send({jsonrpc:'2.0',id:msg.id,result:{content:[{type:'text',text:JSON.stringify(result,null,2)}],isError:false}});
    }else if(msg.id!==undefined)send({jsonrpc:'2.0',id:msg.id,error:{code:-32601,message:'Method not found'}});
  }catch(e:any){send({jsonrpc:'2.0',id:null,error:{code:-32603,message:e?.message||'internal error'}})}
});
