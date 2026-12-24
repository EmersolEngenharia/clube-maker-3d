// Conferência de entrega: a Evolution aceitar a mensagem não prova que ela chegou ao aparelho.
// Consulta a situação de cada envio recente e guarda só a melhor confirmação já vista.
const statuses={SERVER_ACK:'server',ERROR:'error',DELIVERY_ACK:'delivered',READ:'read',PLAYED:'read'};
const rank=['server','error','delivered','read'];
export function bestStatus(values){let best=null;for(const v of values){const s=statuses[v];if(s&&rank.indexOf(s)>rank.indexOf(best))best=s;}return best;}
const tables=['broadcast_deliveries','whatsapp_outbox'];
const MIN=60000;
export function createDeliveryTracker({db,client,enabled,clock=()=>new Date()}){
 let running=false;
 const ago=ms=>new Date(clock().getTime()-ms).toISOString();
 // A cada minuto na primeira hora, depois a cada 30 min, por até 7 dias. "updated" continua sendo a hora do envio.
 async function tick(){if(running||!enabled())return;running=true;try{
  for(const table of tables){
   const jobs=await db.withRequest(()=>db.all(`SELECT id,provider_message_id,delivery_status FROM ${table} WHERE status='sent' AND provider_message_id IS NOT NULL AND updated>=? AND (delivery_status IS NULL OR delivery_status<>'read') AND (delivery_checked_at IS NULL OR delivery_checked_at<=? OR (updated>=? AND delivery_checked_at<=?)) ORDER BY COALESCE(delivery_checked_at,''),updated DESC LIMIT 10`,ago(7*1440*MIN),ago(30*MIN),ago(60*MIN),ago(MIN)));
   for(const job of jobs){
    let found=null,offline=false;try{found=await client.messageStatuses(job.provider_message_id);}catch{offline=true;}
    const status=bestStatus(found||[]),next=rank.indexOf(status)>rank.indexOf(job.delivery_status)?status:job.delivery_status;
    // O id do envio entra na condição: um reenvio no meio da consulta não herda a situação antiga.
    await db.transaction(()=>db.run(`UPDATE ${table} SET delivery_status=?,delivery_checked_at=? WHERE id=? AND provider_message_id=? AND status='sent'`,next,clock().toISOString(),job.id,job.provider_message_id));
    if(offline)return;
   }
  }
 }finally{running=false;}}
 return {tick};
}
