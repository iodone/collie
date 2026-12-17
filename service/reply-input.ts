type Json = Record<string, any>;

export interface ReplyInput {
  space?: string;
  request_id?: string;
  task_ref?: string;
  receipt_ref?: string;
  option?: string;
  message: string;
  turn_id: string;
  snooze_until?: string;
  /** Record the fact only: the Coordinator that already has the words judges and commits. */
  record_only?: boolean;
}

/**
 * The Reply input contract, shared with whoever builds a payload — the CLI and the Inbox mod.
 *
 * A Reply's words are optional, the field is not: an absent `message` becomes `""`, exactly as
 * `collie question answer` fills an absent `--message`. Anything else that is not a string is still refused.
 */
export function replyInput(input: Json): ReplyInput {
  if (typeof input?.turn_id !== "string" || !input.turn_id.trim()) throw new Error("reply requires turn_id");
  const message = input.message ?? "";
  if (typeof message !== "string") throw new Error("reply message must be a string");
  if (input.option === "later" && (!input.request_id || typeof input.snooze_until !== "string")) {
    throw new Error("later requires request_id and snooze_until");
  }
  if (input.snooze_until !== undefined
    && (typeof input.snooze_until !== "string" || !Number.isFinite(Date.parse(input.snooze_until)))) {
    throw new Error("invalid snooze_until");
  }
  return { ...input, message } as ReplyInput;
}
