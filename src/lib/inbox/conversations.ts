import type { Conversation, Contact, Tag } from "@/types";

/**
 * Conversation select that embeds the contact plus its tags, so the Inbox
 * can filter conversations by contact tag without a second round-trip.
 * `contact_tags(tags(*))` returns the join rows; {@link normalizeConversation}
 * flattens them onto `contact.tags`.
 */
export const CONVERSATION_SELECT =
  "*, contact:contacts(*, contact_tags(tags(*)))";

/** Raw shape returned by {@link CONVERSATION_SELECT} before flattening. */
type RawContact = Contact & { contact_tags?: { tags: Tag | null }[] };
type RawConversation = Omit<Conversation, "contact"> & {
  contact?: RawContact | null;
};

/**
 * Flatten the embedded `contact_tags(tags(*))` join into `contact.tags`.
 * Safe to call on rows fetched with {@link CONVERSATION_SELECT}; a row with
 * no contact (e.g. a freshly-inserted conversation) passes through untouched.
 */
export function normalizeConversation(raw: RawConversation): Conversation {
  const rawContact = raw.contact;
  if (!rawContact) return raw as Conversation;

  const { contact_tags, ...contact } = rawContact;
  return {
    ...raw,
    contact: {
      ...contact,
      tags: (contact_tags ?? [])
        .map((ct) => ct.tags)
        .filter((t): t is Tag => t != null),
    },
  };
}

export function normalizeConversations(
  rows: RawConversation[],
): Conversation[] {
  return rows.map(normalizeConversation);
}

export interface ContactFilters {
  /** Tag ids; a conversation matches if its contact has ANY of them (OR). */
  tagIds: string[];
  /** Exact company match, or null for no company filter. */
  company: string | null;
}

/**
 * Whether a conversation passes the contact-based Inbox filters (issue #272).
 * Empty `tagIds` and null `company` are no-ops, so the default (no filters)
 * always matches. Tags use OR logic, consistent with Broadcast audiences.
 */
export function matchesContactFilters(
  conversation: Conversation,
  { tagIds, company }: ContactFilters,
): boolean {
  if (tagIds.length > 0) {
    const contactTagIds = conversation.contact?.tags ?? [];
    if (!contactTagIds.some((t) => tagIds.includes(t.id))) return false;
  }

  if (company !== null && conversation.contact?.company?.trim() !== company) {
    return false;
  }

  return true;
}

/** Same as {@link CONVERSATION_SELECT}, but rows can be filtered by contact. */
export const CONVERSATION_SEARCH_SELECT =
  "*, contact:contacts!inner(*, contact_tags(tags(*)))";

/**
 * PostgREST `or` filter on the embedded contact for an inbox search, or null
 * when there's too little to search for. Phone numbers match however they
 * were typed ("88781 36825", "+91-88781…").
 */
export function contactSearchFilter(search: string): string | null {
  const q = search.trim();
  if (q.length < 2) return null;
  // Inside a quoted PostgREST value only \\ and " are special; % and _ are LIKE wildcards.
  const like = q.replace(/[%_]/g, " ").replace(/[\\"]/g, "");
  const parts = like.trim() ? [`name.ilike."%${like}%"`] : [];
  const digits = phoneSearchDigits(q);
  if (digits) parts.push(`phone.ilike."%${digits}%"`);
  return parts.length ? parts.join(",") : null;
}

/** Digits of a search that looks like a phone number, else null. */
export function phoneSearchDigits(search: string): string | null {
  if (!/^[\d\s+()-]+$/.test(search.trim())) return null;
  const digits = search.replace(/\D/g, "").replace(/^0+/, "");
  return digits.length >= 3 ? digits : null;
}

/** The loaded list plus rows fetched for a search/filter, newest first. */
export function mergeConversations(loaded: Conversation[], extra: Conversation[]): Conversation[] {
  if (!extra.length) return loaded;
  const known = new Set(loaded.map((c) => c.id));
  const added = extra.filter((c) => !known.has(c.id));
  if (!added.length) return loaded;
  return [...loaded, ...added].sort(
    (a, b) => Date.parse(b.last_message_at ?? "") - Date.parse(a.last_message_at ?? "") || 0,
  );
}
