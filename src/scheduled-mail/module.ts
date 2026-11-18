import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import nodemailer from 'nodemailer';
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import { levelAllows } from '../config.js';
import { ImapFlow } from 'imapflow';
import { formatAddresses, parseHeaders } from '../messages.js';
import { ByteBudget, loadAttachmentRefs } from '../forward.js';
import type { Store } from '../http/store.js';
import { ScheduledMailQueue, type ScheduledStatus } from './queue.js';

const recipients = z.union([z.string(), z.array(z.string())]).optional();
const attachment = z.object({filename:z.string(),content:z.string().optional(),content_base64:z.string().optional(),content_type:z.string().optional()});
const scheduleSchema = {
  account:z.string().min(1), to:recipients, cc:recipients, bcc:recipients,
  subject:z.string().optional(), text:z.string().optional(), html:z.string().optional(),
  attachments:z.array(attachment).max(20).optional(),
  reply_to_message:z.object({mailbox:z.string(),uid:z.number().int().positive()}).optional(),
  attach_from_messages:z.array(z.object({mailbox:z.string(),uid:z.number().int().positive(),part:z.string().optional()})).max(20).optional(),
  save_to_sent:z.boolean().optional(),
  idempotency_key:z.string().min(8).max(128).optional(),
  send_at:z.string().datetime({offset:true}).describe('ISO 8601 with explicit timezone, e.g. 2026-11-19T10:30:00+01:00'),
};
type Email = {reply_context?:{messageId?:string;references?:string;mailbox:string;uid:number};to?:string|string[];cc?:string|string[];bcc?:string|string[];subject?:string;text?:string;html?:string;attachments?:{filename:string;content?:string;content_base64?:string;content_type?:string}[];reply_to_message?:unknown;attach_from_messages?:Array<{mailbox:string;uid:number;part?:string}>;save_to_sent?:boolean};
const result=(data:unknown)=>({content:[{type:'text' as const,text:JSON.stringify(data)}],structuredContent:data as Record<string,unknown>});
function accountFor(store:Store,userId:number,name:string){
  const user=store.getUser(userId);
  if(!user || !user.active) throw new Error('User unavailable');
  const account=store.accountConfigs(userId).find(a=>a.name===name);
  if(!account || !account.smtp || !levelAllows(account.access,'send')) throw new Error('Mailbox unavailable or SMTP sending disabled');
  return account;
}
export function registerScheduledMailTools(server:McpServer,queue:ScheduledMailQueue,store:Store,userId:number,originTokenId:number|null=null,originGrantId:number|null=null):void {
  server.registerTool('schedule_email',{
    title:'Schedule email',description:'Queue an approved email for server-side SMTP delivery. Requires mail:send. The client may disconnect after scheduling.',
    inputSchema:scheduleSchema,
    annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:false,openWorldHint:true},
  },async args=>{
    accountFor(store,userId,args.account);
    let payload:Record<string,unknown>={...args};
    if(args.reply_to_message || args.attach_from_messages?.length){
      const account=accountFor(store,userId,args.account);
      const imap=new ImapFlow({host:account.imap.host,port:account.imap.port,secure:account.imap.secure,auth:{user:account.imap.user,pass:account.imap.password},tls:{rejectUnauthorized:account.imap.tlsRejectUnauthorized},logger:false});
      try{
        await imap.connect();
        if(args.reply_to_message){
        const lock=await imap.getMailboxLock(args.reply_to_message.mailbox,{readOnly:true});
        try{
          const msg=await imap.fetchOne(String(args.reply_to_message.uid),{uid:true,envelope:true,headers:['references']},{uid:true});
          if(!msg)throw new Error('Reply source message not found');
          const env=msg.envelope;
          const replyTo=formatAddresses(env?.replyTo?.length?env.replyTo:env?.from);
          payload={...payload,to:args.to??replyTo,subject:args.subject??(env?.subject?.match(/^Re:/i)?env.subject:`Re: ${env?.subject??''}`),reply_context:{messageId:env?.messageId,references:parseHeaders(msg.headers)['references']?.join(' '),mailbox:args.reply_to_message.mailbox,uid:args.reply_to_message.uid}};
        }finally{lock.release();}
        }
        if(args.attach_from_messages?.length){
          const attachments=await loadAttachmentRefs(imap,args.attach_from_messages,new ByteBudget());
          const snapshots=attachments.map(a=>({filename:a.filename??'attachment',content_base64:(a.content as Buffer).toString('base64'),content_type:a.contentType}));
          payload={...payload,attachments:[...(args.attachments??[]),...snapshots],attach_from_messages:undefined};
        }
      }finally{await imap.logout().catch(()=>undefined);}
    }
    if(!payload.to && !args.cc && !args.bcc) throw new Error('Recipient required');
    if(!args.text && !args.html) throw new Error('Message body required');
    const timestamp=Date.parse(args.send_at);
    if(!Number.isFinite(timestamp)) throw new Error('Invalid send_at');
    const job=queue.schedule(userId,args.account,Math.floor(timestamp/1000),payload,originTokenId,args.idempotency_key,originGrantId);
    return result({id:job.id,status:job.status,send_at:args.send_at});
  });
  server.registerTool('list_scheduled',{
    title:'List scheduled emails',description:'List your own scheduled emails and delivery statuses.',
    inputSchema:{status:z.enum(['scheduled','sending','retry_wait','sent','failed','cancelled','delivery_unknown']).optional(),limit:z.number().int().min(1).max(100).optional()},
    annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
  },async args=>result({items:queue.list(userId,args.status as ScheduledStatus|undefined,args.limit)}));
  server.registerTool('get_scheduled',{
    title:'Get scheduled email',description:'Retrieve the delivery status and metadata of one of your queued emails.',
    inputSchema:{id:z.string().uuid()},
    annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
  },async args=>result({item:queue.get(userId,args.id)??null}));
  server.registerTool('cancel_scheduled',{
    title:'Cancel scheduled email',description:'Cancel your own queued email if SMTP delivery has not begun.',
    inputSchema:{id:z.string().uuid()},
    annotations:{readOnlyHint:false,destructiveHint:true,idempotentHint:true,openWorldHint:false},
  },async args=>result({id:args.id,cancelled:queue.cancel(userId,args.id)}));
}
export async function deliverScheduled(store:Store,queue:ScheduledMailQueue):Promise<boolean>{
  const claimed=queue.claim();
  if(!claimed)return false;
  const {job,payload}=claimed;
  try{
    const account=accountFor(store,job.userId,job.account);
    if (job.originTokenId !== null) {
      const token = store.listApiTokens(job.userId).find(t=>t.id===job.originTokenId);
      if (!token || token.revoked_at || (token.expires_at!==null && token.expires_at<=Date.now()/1000) || !token.scopes.split(' ').includes('mail:send')) throw new Error('Originating token no longer authorized');
    }
    if (job.originGrantId !== null) {
      const grant=store.listGrants(job.userId).find(g=>g.id===job.originGrantId);
      if (!grant || !grant.scopes.includes('mail:send') || !grant.scopes.includes('mail:schedule')) throw new Error('Originating OAuth grant no longer authorized');
    }
    const data=payload as Email;
    if(data.attach_from_messages?.length) throw new Error('Unresolved queued attachment references');
    const attachments=(data.attachments??[]).map(a=>{
      if(a.content===undefined && a.content_base64===undefined)throw new Error('Attachment content missing');
      return {filename:a.filename,content:a.content_base64!==undefined?Buffer.from(a.content_base64,'base64'):a.content,contentType:a.content_type};
    });
    const raw=await new MailComposer({
      from:account.smtp!.from??account.imap.user,to:data.to,cc:data.cc,bcc:data.bcc,
      subject:data.subject??'',text:data.text,html:data.html,messageId:job.messageId,date:new Date(job.createdAt*1000),
      attachments,
      inReplyTo:data.reply_context?.messageId,
      references:[data.reply_context?.references,data.reply_context?.messageId].filter(Boolean).join(' ') || undefined,
    }).compile();
    const raw=await composer.build();
    const envelope=composer.getEnvelope();
    const transport=nodemailer.createTransport({
      host:account.smtp!.host,port:account.smtp!.port,secure:account.smtp!.secure,
      auth:account.smtp!.user?{user:account.smtp!.user,pass:account.smtp!.password??''}:undefined,
      tls:{rejectUnauthorized:account.smtp!.tlsRejectUnauthorized},
    });
    try{
      await transport.sendMail({raw,envelope});
      // SMTP acceptance is final even if the optional IMAP Sent copy fails.
      queue.complete(job.id,'sent');
      if ((data.save_to_sent ?? account.smtp!.saveToSent) || data.reply_context) {
        const imap = new ImapFlow({
          host:account.imap.host,port:account.imap.port,secure:account.imap.secure,
          auth:{user:account.imap.user,pass:account.imap.password},
          tls:{rejectUnauthorized:account.imap.tlsRejectUnauthorized},logger:false,
        });
        try {
          await imap.connect();
          if(data.save_to_sent ?? account.smtp!.saveToSent) {
            const folders=await imap.list();
            const sent=folders.find(f=>f.specialUse==='\\Sent');
            if (!sent) throw new Error('Sent folder not found');
            await imap.append(sent.path,raw,['\\Seen']);
          }
          if(data.reply_context) {
            const lock=await imap.getMailboxLock(data.reply_context.mailbox);
            try { await imap.messageFlagsAdd(String(data.reply_context.uid),['\\Answered'],{uid:true}); }
            finally { lock.release(); }
          }
        } catch (error) {
          process.stderr.write(`[mcp-imap] scheduled mail ${job.id}: SMTP accepted; IMAP post-send update failed: ${String(error)}\\n`);
        } finally { await imap.logout().catch(()=>undefined); }
      }
    }catch(error){
      // SMTP may have accepted DATA before a connection failure. Do not blindly retry.
      const err=error as {code?:string;responseCode?:number;command?:string};
      const beforeData = ['ECONNREFUSED','ENOTFOUND','ETIMEDOUT','EAUTH','ESOCKET'].includes(err.code??'') && err.command !== 'DATA';
      const temporary = err.responseCode!==undefined && err.responseCode>=400 && err.responseCode<500;
      const permanent = err.responseCode!==undefined && err.responseCode>=500;
      if ((beforeData || temporary) && job.attempts<4) {
        const delays=[60,300,900];
        queue.complete(job.id,'retry_wait',String(error),Math.floor(Date.now()/1000)+delays[Math.min(job.attempts-1,2)]);
      } else if (permanent || beforeData) queue.complete(job.id,'failed',String(error));
      else queue.complete(job.id,'delivery_unknown',String(error));
    }finally{transport.close();}
  }catch(error){queue.complete(job.id,'failed',String(error));}
  return true;
}
