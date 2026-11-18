import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { AccountManager, type ConnectionPool, ToolError } from '../imap.js';
import type { HttpConfig } from '../http/config.js';
import { permissions } from '../http/oauth.js';
import type { Store } from '../http/store.js';
import { ByteBudget, loadAttachmentRefs } from '../forward.js';
import { accountArg, handler, json } from '../tools/common.js';
import { archiveDelivery, buildMessage, composeSchema, loadReplyContext, submitSmtp } from '../tools/write.js';
import { ScheduledQueue, states, type Row } from './queue.js';

const timestamp = z.iso.datetime({ offset: true });
const write = { readOnlyHint:false, destructiveHint:false, idempotentHint:false, openWorldHint:true };

export class ScheduledMail {
  private readonly queue: ScheduledQueue;
  private readonly timer: ReturnType<typeof setInterval>;
  private active?: Promise<void>;

  constructor(private readonly config: HttpConfig, private readonly store: Store,
              private readonly poolFor: (userId: number) => ConnectionPool) {
    this.queue = new ScheduledQueue(store.db,config.secretKey);
    this.timer = setInterval(() => this.kick(), 1000);
    this.timer.unref();
    this.kick();
  }

  async close() {
    clearInterval(this.timer);
    await this.active;
  }

  private kick() {
    if (this.active || this.config.mode !== 'read-write' || !this.config.allowSend) return;
    this.active = this.tick().catch(() => {
      process.stderr.write('[mcp-imap] Scheduled mail worker could not complete a cycle.\n');
    }).finally(() => { this.active = undefined; });
  }

  private async tick() {
    const now = Date.now();
    this.queue.recover(now);
    const row = this.queue.claim(now,this.config.scheduledMail!.minSpacingMs);
    if (row) await this.deliver(row);
  }

  private async deliver(row: Row) {
    const grant = this.store.listGrants(row.user_id).find((item) => item.id === row.grant_id);
    const saved = this.store.getMailAccount(row.user_id,row.account_id);
    if (!grant || !permissions(grant.scopes).send || !saved || !this.store.getUser(row.user_id)) {
      this.queue.finish(row,'failed','The sending authorization or mailbox is no longer available.');
      return;
    }
    const account = { name:saved.name,...saved.settings };
    const accounts = new AccountManager({ ...this.config, accounts:[account] },this.poolFor(row.user_id));
    if (!accounts.canSend(account.name) || !account.smtp) {
      this.queue.finish(row,'failed','This mailbox no longer permits sending.');
      return;
    }
    const payload = this.queue.payload(row);
    if (payload.sender !== (account.smtp.from ?? account.imap.user)) {
      this.queue.finish(row,'failed','The sender address changed after scheduling.');
      return;
    }
    const raw = Buffer.from(payload.raw,'base64');
    let info;
    try {
      info = await submitSmtp(account.smtp,raw,payload.envelope);
    } catch (error) {
      const response = (error as { responseCode?: number }).responseCode ?? 0;
      if (response >= 400 && response < 500 && row.attempts < 3) {
        this.queue.finish(row,'queued',`SMTP temporarily rejected the message (${response}).`,Date.now()+60_000*2**(row.attempts-1));
      } else if (response >= 400 && response < 600) {
        this.queue.finish(row,'failed',`SMTP rejected the message (${response}).`);
      } else {
        this.queue.finish(row,'uncertain','SMTP acceptance could not be verified; check before resending.');
      }
      return;
    }

    const rejected = Array.isArray(info.rejected) ? info.rejected.length : 0;
    this.queue.finish(row,'sent',rejected ? `SMTP rejected ${rejected} recipient(s).` : null);
    if (!payload.saveToSent && !payload.reply?.messageId) return;
    try {
      await accounts.withClient(account.name,async (client) => {
        const reply = payload.reply?.messageId
          ? await loadReplyContext(client,payload.reply).catch(() => undefined)
          : undefined;
        const answered = reply?.messageId === payload.reply?.messageId ? reply : undefined;
        const result = await archiveDelivery(client,raw,payload.saveToSent,answered);
        if (result.saveError) this.queue.archiveWarning(row.id,'Could not save a copy in Sent.');
      });
    } catch {
      this.queue.archiveWarning(row.id,'Post-send mailbox update failed.');
    }
  }

  register(server: McpServer, accounts: AccountManager, userId: number, grantId: number) {
    if (!accounts.list().some((account) => accounts.canSend(account.name))) return;
    server.registerTool('schedule_email',{
      description:'Schedules an approved email on the server. Confirm recipients, content and time with the user first.',
      inputSchema:{ ...composeSchema,save_to_sent:z.boolean().optional(),send_at:timestamp,
        idempotency_key:z.string().min(1).max(128).optional() },
      annotations:write,
    },handler(async (input) => {
      accounts.assertCanSend(input.account);
      const { send_at,idempotency_key,save_to_sent,...args } = input;
      const at = Date.parse(send_at);
      const hash = this.queue.hash({ ...args,at,save_to_sent });
      const existing = this.queue.existing(userId,idempotency_key,hash);
      if (existing) return json(this.queue.summary(existing));
      if (!Number.isFinite(at) || at <= Date.now()) throw new ToolError('send_at must be in the future.');
      const account = accounts.get(input.account);
      const saved = this.store.listMailAccounts(userId).find((item) => item.name === account.name);
      if (!saved || !account.smtp) throw new ToolError('Mailbox not available for scheduling.');
      const smtp = account.smtp;
      const prepare = async () => accounts.withClient(input.account,async (client) => ({
        reply: args.reply_to_message ? await loadReplyContext(client,args.reply_to_message) : undefined,
        attachments: await loadAttachmentRefs(client,args.attach_from_messages ?? [],new ByteBudget()),
      }));
      const { reply,attachments } = args.reply_to_message || args.attach_from_messages?.length
        ? await prepare() : { reply:undefined,attachments:[] };
      const { raw,envelope,messageId,subject } = await buildMessage(account,args,reply,{ attachments },new Date(at));
      if (!envelope.to.length) throw new ToolError('At least one recipient is required.');
      if (raw.length > this.config.maxAttachmentBytes * 2 + this.config.maxBodyChars * 4) {
        throw new ToolError('The composed message exceeds the scheduled-mail size limit.');
      }
      if (at <= Date.now()) throw new ToolError('send_at passed while preparing the email.');
      const row = this.queue.add(userId,saved.id,grantId,at,idempotency_key,hash,
        { account:account.name,subject,recipients:envelope.to,messageId },
        { raw:raw.toString('base64'),envelope,sender:smtp.from ?? account.imap.user,
          saveToSent:save_to_sent ?? smtp.saveToSent,reply });
      return json(this.queue.summary(row));
    }));

    server.registerTool('list_scheduled',{
      description:'Lists your scheduled messages without bodies or attachments.',
      inputSchema:{ account:accountArg, state:z.enum(states).optional(),
        from:timestamp.optional(),to:timestamp.optional(),offset:z.number().int().min(0).max(100_000).default(0) },
      annotations:{ readOnlyHint:true },
    },handler(async ({ account,state,from,to,offset }) => {
      const mailbox = account ? this.store.listMailAccounts(userId).find((item) => item.name === account) : undefined;
      if (account && !mailbox) throw new ToolError('Mailbox not found.');
      const rows = this.queue.list(userId,mailbox?.id ?? null,state ?? null,from ? Date.parse(from) : null,
        to ? Date.parse(to) : null,offset);
      return json({ items:rows.slice(0,50).map((row) => this.queue.summary(row)),
        next_offset:rows.length > 50 ? offset+50 : null });
    }));

    server.registerTool('cancel_scheduled',{
      description:'Cancels one of your queued emails before the worker starts its SMTP attempt.',
      inputSchema:{ id:z.uuid() },
      annotations:{ ...write,idempotentHint:true },
    },handler(async ({ id }) => {
      const row = this.queue.cancel(userId,id);
      if (!row) throw new ToolError('Scheduled email not found.');
      return json({ ...this.queue.summary(row),cancelled:row.state === 'cancelled' });
    }));
  }
}
