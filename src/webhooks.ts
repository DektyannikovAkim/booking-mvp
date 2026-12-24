import { createHmac, timingSafeEqual } from 'node:crypto';
import type { BookingStore, OutboxEvent } from './db.js';

export function webhookSignature(payload: string, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`;
}

export function signatureValid(payload: string, provided: string | undefined, secret: string): boolean {
  if (!provided) return false;
  const expected = Buffer.from(webhookSignature(payload, secret));
  const received = Buffer.from(provided);
  return expected.length === received.length && timingSafeEqual(expected, received);
}

export type WebhookConfig = { secret: string; url: () => string };

// SQLite owns the durable queue. This single-server worker only tracks IDs
// scheduled for this pass, including the request currently in flight.
export class WebhookDispatcher {
  private readonly scheduled = new Set<string>();
  private readonly shutdown = new AbortController();
  private running = false;

  constructor(private readonly store: BookingStore, private readonly config: WebhookConfig) {}

  retry(adminId?: string): void {
    for (const event of this.store.pendingEvents(20, adminId, adminId !== undefined)) {
      this.enqueue(event.id);
    }
  }

  enqueue(id: string): void {
    if (this.shutdown.signal.aborted) return;
    this.scheduled.add(id);
    if (this.running) return;
    this.running = true;
    setImmediate(() => void this.drain());
  }

  stop(): void {
    this.shutdown.abort();
    this.scheduled.clear();
  }

  private async drain(): Promise<void> {
    try {
      for (const id of this.scheduled) {
        try {
          const event = this.store.getEvent(id);
          if (event?.status === 'pending') await this.deliver(event);
        } catch (error) {
          // A storage error must not fail the booking or stop later events.
          console.error('Webhook outbox error', id, error);
        } finally {
          this.scheduled.delete(id);
        }
      }
    } finally {
      this.running = false;
    }
  }

  private async deliver(event: OutboxEvent): Promise<void> {
    const { signal } = this.shutdown;
    try {
      const response = await fetch(this.config.url(), {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(2500)]),
        headers: {
          'content-type': 'application/json',
          'x-event-id': event.id,
          'x-booking-signature': webhookSignature(event.payload_json, this.config.secret)
        },
        body: event.payload_json
      });
      // Only the status is part of the webhook acknowledgement.
      void response.body?.cancel().catch(() => {});
      if (!response.ok) throw new Error(`Receiver HTTP ${response.status}`);
    } catch (error) {
      if (!signal.aborted) {
        this.store.markWebhookFailed(event.id, error instanceof Error ? error.message : 'Webhook error');
      }
      return;
    }
    if (!signal.aborted) this.store.markWebhookDelivered(event.id);
  }
}
