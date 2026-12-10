/** Every side effect the outbox can carry. Typed end to end: enqueue ↔ worker. */
export type OutboxMessage =
  | { type: 'email.license_issued'; payload: { email: string; licenseKey: string } }
  | { type: 'email.license_key_rotated'; payload: { email: string; licenseKey: string } }
  | {
      type: 'email.sign_in_link';
      payload: { email: string; link: string; expiresInMinutes: number };
    };

export type OutboxMessageType = OutboxMessage['type'];
