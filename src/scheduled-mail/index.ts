import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { AuditLog } from '../audit.js';
import { type AccountConfig, levelAllows } from '../config.js';
import { ByteBudget, loadAttachmentRefs } from '../forward.js';
import type { HttpConfig } from '../http/config.js';
import { permissions } from '../http/oauth.js';
import type { MailAccount, Store } from '../http/store.js';
import { AccountManager, type ConnectionPool, ToolError } from '../imap.js';
import { accountArg, handler, json } from '../tools/common.js';
import { archiveDelivery, buildMessage, composeSchema, loadReplyContext, submitSmtp } from '../tools/write.js';
import { MAX_SCHEDULE_MS, ScheduledQueue, states, type Binding, type Payload, type Row } from './queue.js';

const timestamp = z.iso.datetime({ offset: true });
const write = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };

export class ScheduledMail {
  private readonly queue: ScheduledQueue;
  private readonly timer: ReturnType<typeof setInterval>;
  private active?: Promise<void>;
  private purgeAfter = 0;

  constructor(private readonly config: HttpConfig, private readonly store: Store,
              private readonly poolFor: (userId: number) => ConnectionPool) {
    this.queue = new ScheduledQueue(store, config.secretKey);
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
    if (now >= this.purgeAfter) {
      this.queue.purge(now);
      this.purgeAfter = now + 60_000;
    }
    const row = this.queue.claim(now, this.config.scheduledMail!.minSpacingMs);
    if (row) await this.deliver(row);
  }

  private currentAccount(binding: Binding): AccountConfig | undefined {
    if (!this.store.getUser(binding.userId)) return;
    const saved = this.store.getMailAccount(binding.userId, binding.accountId);
    if (!saved?.scheduleIdentity || saved.scheduleIdentity !== binding.accountIdentity
        || !saved.settings.smtp || !levelAllows(saved.settings.access, 'send')) return;
    return { name: saved.name, ...saved.settings };
  }

  private authorizedAccount(binding: Binding): AccountConfig | undefined {
    if (this.config.mode !== 'read-write' || !this.config.allowSend) return;
    const grant = this.store.getActiveGrant(binding.userId, binding.grantId);
    if (!grant || grant.scheduleIdentity !== binding.grantIdentity || !permissions(grant.scopes).send) return;
    return this.currentAccount(binding);
  }

  private async deliver(row: Row) {
    const binding = { userId: row.user_id, accountId: row.account_id, accountIdentity: row.account_identity,
      grantId: row.grant_id, grantIdentity: row.grant_identity };
    let payload: Payload;
    try {
      payload = this.queue.payload(row);
    } catch {
      this.queue.finish(row, 'failed', 'The stored message could not be opened.');
      return;
    }
    const raw = Buffer.from(payload.raw, 'base64');
    const account = this.store.tx(() => this.authorizedAccount(binding));
    if (!account?.smtp) {
      this.queue.finish(row, 'failed', 'The sending authorization or mailbox is no longer available.');
      return;
    }
    if (payload.sender !== (account.smtp.from ?? account.imap.user)) {
      this.queue.finish(row, 'failed', 'The sender address changed after scheduling.');
      return;
    }

    let info;
    try {
      // This is the authorization cutoff. From here the SMTP server may accept the message.
      info = await submitSmtp(account.smtp, raw, payload.envelope);
    } catch (error) {
      const response = (error as { responseCode?: number }).responseCode ?? 0;
      if (response >= 400 && response < 500 && row.attempts < 3) {
        this.queue.retry(row, `SMTP temporarily rejected the message (${response}).`,
          Date.now() + 60_000 * 2 ** (row.attempts - 1), () => Boolean(this.authorizedAccount(binding)));
      } else if (response >= 400 && response < 600) {
        this.queue.finish(row, 'failed', `SMTP rejected the message (${response}).`);
      } else {
        this.queue.finish(row, 'uncertain', 'SMTP acceptance could not be verified; check before resending.');
      }
      return;
    }

    const delivery = { accepted: info.accepted, rejected: info.rejected };
    const state = delivery.rejected.length ? 'partial' : 'sent';
    const recorded = this.queue.finish(row, state, null, { delivery });
    if (!recorded || (!payload.saveToSent && !payload.reply?.messageId && !this.config.logFolder)) return;

    try {
      const current = this.currentAccount(binding);
      if (!current) {
        this.queue.archiveWarning(row.id, 'Post-send mailbox updates skipped because its settings or access changed.');
        return;
      }
      const accounts = new AccountManager({ ...this.config, accounts: [current] }, this.poolFor(row.user_id));
      await accounts.withClient(current.name, async (client) => {
        if (!this.currentAccount(binding)) return;
        const audit = new AuditLog(this.config.logFolder, payload.actor, this.config.notesFolder);
        const summary = this.queue.summary(row);
        const log = await audit.write(client, current, {
          action: 'schedule_email',
          summary: state === 'partial' ? 'Scheduled mail partially accepted by SMTP' : 'Scheduled mail accepted by SMTP',
          details: { id: row.id, messageId: summary.messageId, subject: summary.subject, ...delivery },
        });
        if (log.logWarning) this.queue.archiveWarning(row.id, 'Could not write the scheduled-mail audit entry.');

        const reply = payload.reply?.messageId
          ? await loadReplyContext(client, payload.reply).catch(() => undefined)
          : undefined;
        const answered = reply?.messageId === payload.reply?.messageId ? reply : undefined;
        if (answered) audit.assertNotProtected(client, answered.mailbox);
        const result = await archiveDelivery(client, raw, payload.saveToSent, answered);
        if (result.saveError) this.queue.archiveWarning(row.id, 'Could not save a copy in Sent.');
      });
    } catch {
      this.queue.archiveWarning(row.id, 'Post-send mailbox update failed.');
    }
  }

  register(server: McpServer, accounts: AccountManager, mailboxes: readonly MailAccount[], userId: number,
           grantId: number, grantIdentity: string, actor: string) {
    if (!accounts.list().some((account) => accounts.canSend(account.name))) return;

    server.registerTool('schedule_email', {
      description: 'Schedules an approved email on the server. Confirm recipients, content and time with the user first.',
      inputSchema: { ...composeSchema, subject: z.string().max(998).optional(), save_to_sent: z.boolean().optional(),
        send_at: timestamp, idempotency_key: z.string().min(1).max(128).optional() },
      annotations: write,
    }, handler(async (input) => {
      accounts.assertCanSend(input.account);
      const { send_at, idempotency_key, save_to_sent, ...args } = input;
      const at = Date.parse(send_at);
      const account = accounts.get(input.account);
      const mailbox = mailboxes.find((item) => item.name === account.name);
      if (!mailbox || !account.smtp) throw new ToolError('Mailbox not available for scheduling.');
      const binding = { userId, grantId, grantIdentity, accountId: mailbox.id, accountIdentity: mailbox.scheduleIdentity };
      const authorized = () => Boolean(this.authorizedAccount(binding));
      if (!authorized()) throw new ToolError('The sending authorization or mailbox is no longer available.');
      const hash = this.queue.hash({ ...args, at, save_to_sent });
      const existing = this.queue.existing(userId, idempotency_key, hash);
      if (existing) return json(this.queue.summary(existing));
      const now = Date.now();
      if (!Number.isFinite(at) || at <= now || at > now + MAX_SCHEDULE_MS) {
        throw new ToolError('send_at must be in the next 30 days.');
      }
      if ((args.text?.length ?? 0) + (args.html?.length ?? 0) > this.config.maxBodyChars) {
        throw new ToolError('Message bodies exceed the scheduled-mail size limit.');
      }

      const budget = new ByteBudget(this.config.maxAttachmentBytes);
      for (const attachment of args.attachments ?? []) {
        const bytes = attachment.content_base64 === undefined
          ? Buffer.byteLength(attachment.content ?? '') : Buffer.byteLength(attachment.content_base64, 'base64');
        budget.take(bytes);
      }
      const prepare = async () => accounts.withClient(input.account, async (client) => {
        if (args.reply_to_message?.mailbox) {
          new AuditLog(this.config.logFolder, actor, this.config.notesFolder).assertNotProtected(client, args.reply_to_message.mailbox);
        }
        return {
          reply: args.reply_to_message ? await loadReplyContext(client, args.reply_to_message) : undefined,
          attachments: await loadAttachmentRefs(client, args.attach_from_messages ?? [], budget),
        };
      });
      const { reply, attachments } = args.reply_to_message || args.attach_from_messages?.length
        ? await prepare() : { reply: undefined, attachments: [] };
      const { raw, envelope, messageId, subject } = await buildMessage(account, args, reply, { attachments }, new Date(at));
      if (!envelope.to.length) throw new ToolError('At least one recipient is required.');
      if (envelope.to.length > 100 || envelope.to.some(address => address.length > 320)) {
        throw new ToolError('The scheduled-mail recipient limit was exceeded.');
      }
      if (raw.length > this.config.maxAttachmentBytes * 2 + this.config.maxBodyChars * 4) {
        throw new ToolError('The composed message exceeds the scheduled-mail size limit.');
      }
      const row = this.queue.add(binding, at, idempotency_key, hash,
        { account: account.name, subject: subject.slice(0, 998), recipients: envelope.to, messageId },
        { raw: raw.toString('base64'), envelope, sender: account.smtp.from ?? account.imap.user,
          saveToSent: save_to_sent ?? account.smtp.saveToSent, actor, reply },
        this.config.scheduledMail!, authorized);
      return json(this.queue.summary(row));
    }));

    server.registerTool('list_scheduled', {
      description: 'Lists your scheduled messages without bodies or attachments.',
      inputSchema: { account: accountArg, state: z.enum(states).optional(),
        from: timestamp.optional(), to: timestamp.optional(), offset: z.number().int().min(0).max(100_000).default(0) },
      annotations: { readOnlyHint: true },
    }, handler(async ({ account, state, from, to, offset }) => {
      const mailbox = account ? this.store.listMailAccounts(userId).find((item) => item.name === account) : undefined;
      if (account && !mailbox) throw new ToolError('Mailbox not found.');
      const rows = this.queue.list(userId, mailbox?.id ?? null, state ?? null, from ? Date.parse(from) : null,
        to ? Date.parse(to) : null, offset);
      return json({ items: rows.slice(0, 50).map((row) => this.queue.summary(row)),
        next_offset: rows.length > 50 ? offset + 50 : null });
    }));

    server.registerTool('cancel_scheduled', {
      description: 'Cancels one of your queued emails before the worker starts its SMTP attempt.',
      inputSchema: { id: z.uuid() },
      annotations: { ...write, idempotentHint: true },
    }, handler(async ({ id }) => {
      const row = this.queue.cancel(userId, id);
      if (!row) throw new ToolError('Scheduled email not found.');
      return json({ ...this.queue.summary(row), cancelled: row.state === 'cancelled' });
    }));
  }
}
