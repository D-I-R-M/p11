import { PublishCommand, SNSClient, SubscribeCommand, UnsubscribeCommand } from "@aws-sdk/client-sns";
import { log } from "../log";
import type { Contact } from "../types";

export interface Notifier {
  /** Returns a handle (subscription ARN) used to cancel later. */
  subscribe(contact: Contact, journeyId: string): Promise<string | undefined>;
  unsubscribe(handle: string): Promise<void>;
  publish(journeyId: string, subject: string, body: string): Promise<void>;
}

/**
 * One SNS topic fans out to every user; each subscription carries a filter policy on `journeyId`
 * so a message reaches only the owner of that journey. Email subscribers must confirm via the link
 * AWS sends them, which also protects third parties from unsolicited alerts.
 */
export class SnsNotifier implements Notifier {
  constructor(
    private readonly topicArn: string,
    private readonly sns = new SNSClient({}),
    private readonly allowSms = false,
  ) {}

  async subscribe(contact: Contact, journeyId: string) {
    if (contact.kind === "sms" && !this.allowSms) throw new Error("SMS is not enabled on this deployment");
    const r = await this.sns.send(
      new SubscribeCommand({
        TopicArn: this.topicArn,
        Protocol: contact.kind === "email" ? "email" : "sms",
        Endpoint: contact.endpoint,
        Attributes: { FilterPolicy: JSON.stringify({ journeyId: [journeyId] }) },
        ReturnSubscriptionArn: true,
      }),
    );
    return r.SubscriptionArn;
  }

  async unsubscribe(handle: string) {
    if (!handle || handle === "pending confirmation") return;
    try {
      await this.sns.send(new UnsubscribeCommand({ SubscriptionArn: handle }));
    } catch (e) {
      log.warn("unsubscribe failed", { message: (e as Error).message });
    }
  }

  async publish(journeyId: string, subject: string, body: string) {
    await this.sns.send(
      new PublishCommand({
        TopicArn: this.topicArn,
        Subject: subject,
        Message: body,
        MessageAttributes: { journeyId: { DataType: "String", StringValue: journeyId } },
      }),
    );
  }
}

/** Local/dev notifier: prints instead of sending. */
export class ConsoleNotifier implements Notifier {
  readonly sent: { journeyId: string; subject: string; body: string }[] = [];
  async subscribe(_c: Contact, journeyId: string) {
    log.info("console notifier: subscribed", { journeyId });
    return `local:${journeyId}`;
  }
  async unsubscribe() {}
  async publish(journeyId: string, subject: string, body: string) {
    this.sent.push({ journeyId, subject, body });
    console.log(`\n--- NOTIFICATION for ${journeyId} ---\n${subject}\n\n${body}\n---`);
  }
}
