import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import { z } from 'zod';
import { AuditLog } from '../audit.js';
import { type AccountConfig, levelAllows } from '../config.js';
import { ByteBudget, loadAttachmentRefs } from '../forward.js';
import type { HttpConfig } from '../http/config.js';
import { permissions } from '../http/oauth.js';
import type { MailAccount, Store } from '../http/store.js';
import { formatAddresses, parseHeaders } from '../messages.js';
import { AUTHORIZATION_INVALID, ScheduledMailQueue, scheduledStatuses, type Binding, type Delivery, type Origin } from './queue.js';

const recipients = z.union([z.string().max(32_000), z.array(z.string().max(320)).max(100)]).optional();
const attachment = z.object({
  filename: z.string().max(255), content: z.string().optional(), content_base64: z.string().optional(), content_type: z.string().optional(),
});
const scheduleSchema = {
  account: z.string().min(1), to: recipients, cc: recipients, bcc: recipients,
  subject: z.string().max(998).optional(), text: z.string().optional(), html: z.string().optional(),
  attachments: z.array(attachment).max(20).optional(),
  reply_to_message: z.object({ mailbox: z.string(), uid: z.number().int().positive() }).optional(),
  attach_from_messages: z.array(z.object({ mailbox: z.string(), uid: z.number().int().positive(), part: z.string().optional() })).max(20).optional(),
  save_to_sent: z.boolean().optional(), idempotency_key: z.string().min(8).max(128).optional(),
  send_at: z.iso.datetime({ offset: true }).describe('ISO 8601 with explicit timezone, e.g. 2026-11-19T10:30:00+01:00'),
};
type Draft = z.infer<z.ZodObject<typeof scheduleSchema>>;
interface ReplyContext { messageId?: string; references?: string; mailbox: string; uid: number }
type Email = Pick<Draft, 'to' | 'cc' | 'bcc' | 'subject' | 'text' | 'html' | 'attachments' | 'save_to_sent'>
  & { reply_context?: ReplyContext };
type Limits = Pick<HttpConfig, 'maxBodyChars' | 'maxAttachmentBytes'>;

const result = (data: Record<string, unknown>) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data) }], structuredContent: data });

function currentAccount(store: Store, userId: number, binding: Binding): AccountConfig | undefined {
  if (!store.getUser(userId)) return;
  const mailbox = store.getMailAccount(userId, binding.mailboxId);
  if (!mailbox?.scheduleIdentity || mailbox.scheduleIdentity !== binding.mailboxIdentity
      || !mailbox.settings.smtp || !levelAllows(mailbox.settings.access, 'send')) return;
  return { name: mailbox.name, ...mailbox.settings };
}

function authorizedAccount(store: Store, userId: number, binding: Binding): AccountConfig | undefined {
  const { origin } = binding;
  if (origin.kind !== 'web') {
    const credential = origin.kind === 'oauth' ? store.getActiveGrant(userId, origin.id) : store.getActiveApiToken(userId, origin.id);
    if (!credential?.scheduleIdentity || credential.scheduleIdentity !== origin.identity || !permissions(credential.scopes).schedule) return;
  }
  return currentAccount(store, userId, binding);
}

function mailboxClient(account: AccountConfig) {
  const { imap } = account;
  return new ImapFlow({ host: imap.host, port: imap.port, secure: imap.secure, auth: { user: imap.user, pass: imap.password },
    tls: { rejectUnauthorized: imap.tlsRejectUnauthorized }, logger: false, connectionTimeout: 15_000, socketTimeout: 60_000 });
}

function composer(data: Email, account: AccountConfig, messageId?: string) {
  return new MailComposer({
    from: account.smtp?.from ?? account.imap.user,
    to: data.to, cc: data.cc, bcc: data.bcc, subject: data.subject ?? '', text: data.text, html: data.html, messageId,
    attachments: data.attachments?.map(a => ({
      filename: a.filename, contentType: a.content_type,
      content: a.content_base64 === undefined ? a.content : Buffer.from(a.content_base64, 'base64'),
    })),
    inReplyTo: data.reply_context?.messageId,
    references: [data.reply_context?.references, data.reply_context?.messageId].filter(Boolean).join(' ') || undefined,
  }).compile();
}

export async function enqueueScheduled(store: Store, queue: ScheduledMailQueue, config: Limits, userId: number,
                                       mailboxes: readonly MailAccount[], origin: Origin, actor: string, args: Draft) {
  const mailbox = mailboxes.find(item => item.name === args.account);
  if (!mailbox) throw new Error(AUTHORIZATION_INVALID);
  const binding: Binding = { mailboxId: mailbox.id, mailboxIdentity: mailbox.scheduleIdentity, origin, actor };
  const authorized = () => Boolean(authorizedAccount(store, userId, binding));
  const account = authorizedAccount(store, userId, binding);
  if (!account) throw new Error(AUTHORIZATION_INVALID);
  if (!args.text && !args.html) throw new Error('Message body required');
  if ((args.text?.length ?? 0) + (args.html?.length ?? 0) > config.maxBodyChars) throw new Error('Message body exceeds the configured limit');

  const budget = new ByteBudget(config.maxAttachmentBytes);
  const attachments = [...(args.attachments ?? [])];
  for (const item of attachments) {
    if (item.content === undefined && item.content_base64 === undefined) throw new Error('Attachment content missing');
    budget.take(item.content_base64 === undefined
      ? Buffer.byteLength(item.content ?? '') : Buffer.byteLength(item.content_base64, 'base64'));
  }

  const data: Email = { to: args.to, cc: args.cc, bcc: args.bcc, subject: args.subject, text: args.text, html: args.html,
    attachments, save_to_sent: args.save_to_sent ?? account.smtp!.saveToSent };
  if (args.reply_to_message || args.attach_from_messages?.length) {
    const imap = mailboxClient(account);
    try {
      await imap.connect();
      if (args.reply_to_message) {
        const { mailbox: path, uid } = args.reply_to_message;
        const lock = await imap.getMailboxLock(path, { readOnly: true });
        try {
          const message = await imap.fetchOne(String(uid), { uid: true, envelope: true, headers: ['references'] }, { uid: true });
          if (!message) throw new Error('Reply source message not found');
          const env = message.envelope;
          data.to ??= formatAddresses(env?.replyTo?.length ? env.replyTo : env?.from);
          data.subject ??= env?.subject?.match(/^Re:/i) ? env.subject : `Re: ${env?.subject ?? ''}`;
          data.reply_context = { messageId: env?.messageId, references: parseHeaders(message.headers)['references']?.join(' '),
            mailbox: path, uid };
        } finally {
          lock.release();
        }
      }
      if (args.attach_from_messages?.length) {
        const snapshots = await loadAttachmentRefs(imap, args.attach_from_messages, budget);
        attachments.push(...snapshots.map(item => ({ filename: item.filename || 'attachment',
          content_base64: (item.content as Buffer).toString('base64'), content_type: item.contentType })));
      }
    } finally {
      await imap.logout().catch(() => undefined);
    }
  }

  const envelope = composer({ ...data, attachments: undefined }, account).getEnvelope();
  if (!envelope.to.length) throw new Error('Recipient required');
  if (envelope.to.length > 100 || envelope.to.some(address => address.length > 320)) throw new Error('Recipient limit exceeded');
  const { send_at, idempotency_key, ...request } = args;
  const timestamp = Date.parse(send_at);
  if (!Number.isFinite(timestamp)) throw new Error('Invalid send_at');
  return queue.schedule(userId, account.name, Math.floor(timestamp / 1000), data, binding, authorized, idempotency_key, request);
}

export function registerScheduledMailTools(server: McpServer, queue: ScheduledMailQueue, store: Store, config: Limits,
                                           userId: number, mailboxes: readonly MailAccount[], origin: Origin, actor: string): void {
  server.registerTool('schedule_email', {
    title: 'Schedule email',
    description: 'Queue an approved email for server-side SMTP delivery. Confirm recipients, content and time with the user first.',
    inputSchema: scheduleSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async args => {
    const job = await enqueueScheduled(store, queue, config, userId, mailboxes, origin, actor, args);
    return result({ id: job.id, status: job.status, send_at: args.send_at });
  });
  server.registerTool('list_scheduled', {
    title: 'List scheduled emails', description: 'List your own scheduled emails and delivery statuses.',
    inputSchema: { status: z.enum(scheduledStatuses).optional(), limit: z.number().int().min(1).max(100).optional() },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async args => result({ items: queue.list(userId, args.status, args.limit) }));
  server.registerTool('get_scheduled', {
    title: 'Get scheduled email', description: 'Retrieve the delivery status and metadata of one of your queued emails.',
    inputSchema: { id: z.string().uuid() },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async args => result({ item: queue.get(userId, args.id) ?? null }));
  server.registerTool('cancel_scheduled', {
    title: 'Cancel scheduled email', description: 'Cancel your own queued email if SMTP delivery has not begun.',
    inputSchema: { id: z.string().uuid() },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, async args => result({ id: args.id, cancelled: queue.cancel(userId, args.id) }));
}

export async function deliverScheduled(store: Store, queue: ScheduledMailQueue,
                                       config: Pick<HttpConfig, 'logFolder' | 'notesFolder'>): Promise<boolean> {
  const claimed = queue.claim();
  if (!claimed) return false;
  const { job, payload, binding } = claimed;
  const data = payload as Email;
  const authorize = () => authorizedAccount(store, job.userId, binding);
  const prepareAccount = authorize();
  if (!prepareAccount) {
    queue.complete(job.id, 'failed', AUTHORIZATION_INVALID);
    return true;
  }

  let raw: Buffer;
  let envelope;
  try {
    const message = composer(data, prepareAccount, job.messageId);
    envelope = message.getEnvelope();
    raw = await message.build();
  } catch {
    queue.complete(job.id, 'failed', 'The stored message could not be composed.');
    return true;
  }
  const account = store.tx(authorize);
  if (!account?.smtp) {
    queue.complete(job.id, 'failed', AUTHORIZATION_INVALID);
    return true;
  }

  let info;
  const transport = nodemailer.createTransport({
    host: account.smtp.host, port: account.smtp.port, secure: account.smtp.secure,
    auth: account.smtp.user ? { user: account.smtp.user, pass: account.smtp.password ?? '' } : undefined,
    tls: { rejectUnauthorized: account.smtp.tlsRejectUnauthorized },
    connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 60_000,
  });
  try {
    // At this point any subsequent disconnect could leave SMTP acceptance uncertain.
    info = await transport.sendMail({ raw, envelope });
  } catch (error) {
    const code = (error as { responseCode?: number }).responseCode ?? 0;
    const temporary = code >= 400 && code < 500;
    if (temporary && job.attempts < 4) {
      const delays = [60, 300, 900];
      queue.complete(job.id, 'retry_wait', `SMTP temporarily rejected the message (${code}).`,
        Math.floor(Date.now() / 1000) + delays[job.attempts - 1], undefined, () => Boolean(authorize()));
    } else if (temporary || (code >= 500 && code < 600)) {
      queue.complete(job.id, 'failed', `SMTP rejected the message (${code}).`);
    } else {
      queue.complete(job.id, 'delivery_unknown', 'SMTP acceptance could not be verified. Check before resending.');
    }
    return true;
  } finally {
    transport.close();
  }

  const delivery: Delivery = { outcome: info.rejected.length ? 'partial' : 'accepted', accepted: info.accepted, rejected: info.rejected };
  if (!queue.complete(job.id, 'sent', undefined, undefined, delivery)) return true;
  if (!data.save_to_sent && !data.reply_context?.messageId && !config.logFolder) return true;
  const mailbox = currentAccount(store, job.userId, binding);
  if (!mailbox) {
    queue.note(job.id, 'Post-send mailbox updates skipped because the mailbox changed.');
    return true;
  }
  const imap = mailboxClient(mailbox);
  try {
    await imap.connect();
    if (!currentAccount(store, job.userId, binding)) {
      queue.note(job.id, 'Post-send mailbox updates skipped because the mailbox changed.');
      return true;
    }
    const audit = new AuditLog(config.logFolder, binding.actor, config.notesFolder);
    const log = await audit.write(imap, mailbox, {
      action: 'schedule_email',
      summary: delivery.outcome === 'partial' ? 'Scheduled mail partially accepted by SMTP' : 'Scheduled mail accepted by SMTP',
      details: { id: job.id, messageId: job.messageId, accepted: delivery.accepted, rejected: delivery.rejected },
    });
    if (log.logWarning) queue.note(job.id, 'Could not write the scheduled-mail audit entry.');
    if (data.save_to_sent) {
      const sent = (await imap.list()).find(folder => folder.specialUse === '\\Sent');
      if (!sent || !await imap.append(sent.path, raw, ['\\Seen'])) queue.note(job.id, 'Could not save a copy in Sent.');
    }
    const reply = data.reply_context;
    if (reply?.messageId) {
      audit.assertNotProtected(imap, reply.mailbox);
      const lock = await imap.getMailboxLock(reply.mailbox);
      try {
        const source = await imap.fetchOne(String(reply.uid), { envelope: true }, { uid: true });
        if (source && source.envelope?.messageId === reply.messageId) {
          await imap.messageFlagsAdd(String(reply.uid), ['\\Answered'], { uid: true });
        }
      } finally {
        lock.release();
      }
    }
  } catch {
    queue.note(job.id, 'Post-send mailbox update failed.');
  } finally {
    await imap.logout().catch(() => undefined);
  }
  return true;
}
