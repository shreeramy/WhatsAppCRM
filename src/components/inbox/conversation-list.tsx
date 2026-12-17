"use client";

import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { createClient } from "@/lib/supabase/client";
import {
  CONVERSATION_SEARCH_SELECT,
  CONVERSATION_SELECT,
  contactSearchFilter,
  matchesContactFilters,
  mergeConversations,
  normalizeConversations,
  phoneSearchDigits,
} from "@/lib/inbox/conversations";
import { cn } from "@/lib/utils";
import type { Conversation, ConversationStatus, Tag } from "@/types";
import { Search, ChevronDown, X } from "lucide-react";
import { formatDistanceToNow } from "date-fns";
import { useTranslations } from "next-intl";
import { Input } from "@/components/ui/input";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ScrollArea } from "@/components/ui/scroll-area";
import { useAuth } from "@/hooks/use-auth";
import { DateRangeFilter } from "@/components/ui/date-range-filter";
import { ALL_TIME, inRange, type DateRangeValue } from "@/lib/date-range";
import { formatPhoneDisplay } from "@/lib/whatsapp/phone-utils";

interface ConversationListProps {
  activeConversationId: string | null;
  onSelect: (conversation: Conversation) => void;
  conversations: Conversation[];
  onConversationsLoaded: (conversations: Conversation[]) => void;
  /**
   * Increment to force the fetch effect below to refire. The parent
   * bumps this on realtime reconnect / tab visibility → visible so the
   * list catches up on any events sent while the WS was disconnected
   * or the tab was throttled. Optional so existing callers keep working.
   */
  resyncToken?: number;
}

const STATUS_COLORS: Record<ConversationStatus, string> = {
  open: "bg-primary",
  pending: "bg-amber-500",
  closed: "bg-muted-foreground",
};



/** Tags shown per chat row; the rest collapse into "+N". */
const MAX_ROW_TAGS = 3;

type InboxFilter =
  | ConversationStatus
  | "all"
  | "unread"
  | "unreplied"
  | "mine"
  | "unassigned"
  | "blocked";

export function ConversationList({
  activeConversationId,
  onSelect,
  conversations,
  onConversationsLoaded,
  resyncToken = 0,
}: ConversationListProps) {
  const t = useTranslations("Inbox.conversationList");
  
  const FILTER_OPTIONS: { label: string; value: InboxFilter }[] = useMemo(() => [
    { label: t("filterAll"), value: "all" },
    { label: t("filterMine"), value: "mine" },
    { label: t("filterUnassigned"), value: "unassigned" },
    { label: t("filterBlocked"), value: "blocked" },
    { label: t("filterUnread"), value: "unread" },
    { label: t("filterUnreplied"), value: "unreplied" },
    { label: t("filterOpen"), value: "open" },
    { label: t("filterPending"), value: "pending" },
    { label: t("filterClosed"), value: "closed" },
  ], [t]);

  const [search, setSearch] = useState("");
  const { user, accountRole, accountId, canManageMembers } = useAuth();
  // Owners/admins: see which agent each chat belongs to, and filter by agent.
  const [members, setMembers] = useState<{ user_id: string; name: string }[]>([]);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  useEffect(() => {
    if (!canManageMembers || !accountId) return;
    let cancelled = false;
    (async () => {
      const { data } = await createClient()
        .from("profiles")
        .select("user_id, full_name, email")
        .eq("account_id", accountId)
        .order("full_name");
      if (cancelled) return;
      setMembers(
        (data ?? []).map((p) => ({
          user_id: p.user_id as string,
          name: (p.full_name as string) || (p.email as string) || "—",
        })),
      );
    })();
    return () => {
      cancelled = true;
    };
  }, [canManageMembers, accountId]);
  const memberName = useMemo(
    () => new Map(members.map((m) => [m.user_id, m.name])),
    [members],
  );
  const chatsPerAgent = useMemo(() => {
    const counts = new Map<string, number>();
    for (const c of conversations) {
      if (c.assigned_agent_id && c.status !== "closed") {
        counts.set(c.assigned_agent_id, (counts.get(c.assigned_agent_id) ?? 0) + 1);
      }
    }
    return counts;
  }, [conversations]);
  const [filter, setFilter] = useState<InboxFilter>("all");
  // Agents start on their own chats; once the role is known, apply that
  // default once — never override a filter the user already picked.
  const defaultApplied = useRef(false);
  useEffect(() => {
    if (defaultApplied.current || !accountRole) return;
    defaultApplied.current = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (accountRole === "agent") setFilter((f) => (f === "all" ? "mine" : f));
  }, [accountRole]);
  const [dateRange, setDateRange] = useState<DateRangeValue>(ALL_TIME);
  const [loading, setLoading] = useState(true);
  // Contact-based filters (issue #272). Tags use OR logic (a conversation
  // matches if its contact carries any selected tag), consistent with
  // Broadcast audience filtering. Company is an exact match on the field.
  const [tags, setTags] = useState<Tag[]>([]);
  const [selectedTagIds, setSelectedTagIds] = useState<string[]>([]);
  const [selectedCompany, setSelectedCompany] = useState<string | null>(null);

  // Keep the latest callback in a ref so the fetch effect below can
  // have a stable, empty-dep identity. Previously the fetch useCallback
  // depended on `onConversationsLoaded`, which depends on the parent's
  // `deepLinkConvId` — so every URL change (including one the parent
  // triggered via router.replace after a click) caused a fresh
  // conversations fetch. That extra refetch was the trigger for the
  // deep-link auto-select running a second time and wiping the active
  // thread's messages.
  // Mutation lives in an effect (not render) per React 19's refs rule;
  // the fetch runs once on mount so it's fine to read the slightly
  // older value — the very next render updates the ref for any
  // subsequent async completion.
  const onConversationsLoadedRef = useRef(onConversationsLoaded);
  useEffect(() => {
    onConversationsLoadedRef.current = onConversationsLoaded;
  });

  useEffect(() => {
    const supabase = createClient();
    let cancelled = false;

    (async () => {
      const { data, error } = await supabase
        .from("conversations")
        .select(CONVERSATION_SELECT)
        .order("last_message_at", { ascending: false });

      if (cancelled) return;

      if (error) {
        // Supabase errors have non-enumerable properties — log fields explicitly
        console.error("Failed to fetch conversations:", {
          message: error.message,
          details: error.details,
          hint: error.hint,
          code: error.code,
        });
        setLoading(false);
        return;
      }

      onConversationsLoadedRef.current(normalizeConversations(data ?? []));
      setLoading(false);
    })();

    return () => {
      cancelled = true;
    };
    // `resyncToken` is included so the parent can force a refetch when
    // the realtime channel reconnects or the tab regains focus — catches
    // up on any events sent while the WS was disconnected or throttled.
  }, [resyncToken]);

  // The list above holds only the newest 1,000 chats (the API's row limit),
  // so a search or a narrowing filter also asks the database for its matches.
  const [extra, setExtra] = useState<Conversation[]>([]);
  const userId = user?.id;
  useEffect(() => {
    const contactFilter = contactSearchFilter(search);
    const narrowing = !["all", "open", "closed"].includes(filter) || !!selectedAgentId;
    let cancelled = false;
    const timer = setTimeout(async () => {
      if (!contactFilter && !narrowing) {
        setExtra([]);
        return;
      }
      let query = createClient().from("conversations").select(CONVERSATION_SEARCH_SELECT);
      if (contactFilter) query = query.or(contactFilter, { referencedTable: "contact" });
      if (filter === "mine" && userId) query = query.eq("assigned_agent_id", userId);
      else if (filter === "unassigned") query = query.is("assigned_agent_id", null);
      else if (filter === "unread") query = query.gt("unread_count", 0);
      else if (filter === "unreplied") query = query.eq("last_message_sender", "customer").neq("status", "closed");
      else if (filter === "blocked") query = query.not("contact.blocked_at", "is", null);
      else if (filter !== "all") query = query.eq("status", filter);
      if (selectedAgentId) query = query.eq("assigned_agent_id", selectedAgentId);
      const { data, error } = await query
        .order("last_message_at", { ascending: false })
        .limit(contactFilter ? 100 : 1000);
      if (cancelled) return;
      if (error) {
        console.error("Inbox search failed:", error.message);
        return;
      }
      setExtra(normalizeConversations(data ?? []));
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [search, filter, selectedAgentId, userId]);
  const allConversations = useMemo(() => mergeConversations(conversations, extra), [conversations, extra]);

  // Tag definitions for the filter picker — loaded once so labels/colours
  // stay stable regardless of which conversations happen to be loaded.
  useEffect(() => {
    const supabase = createClient();
    let cancelled = false;
    (async () => {
      const { data } = await supabase.from("tags").select("*").order("name");
      if (!cancelled && data) setTags(data as Tag[]);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Company options are derived from the loaded conversations — there's no
  // separate companies table, and only companies with a live conversation
  // are worth offering as an inbox filter.
  const companies = useMemo(() => {
    const set = new Set<string>();
    for (const c of conversations) {
      const co = c.contact?.company?.trim();
      if (co) set.add(co);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [conversations]);

  const tagsById = useMemo(() => {
    const m = new Map<string, Tag>();
    for (const t of tags) m.set(t.id, t);
    return m;
  }, [tags]);

  const filtered = useMemo(() => {
    let result = allConversations;

    // Blocked contacts only appear under the "Blocked" filter.
    result =
      filter === "blocked"
        ? result.filter((c) => !!c.contact?.blocked_at)
        : result.filter((c) => !c.contact?.blocked_at);

    if (filter === "blocked") {
      // already narrowed above
    } else if (filter === "unread") {
      result = result.filter((c) => c.unread_count > 0);
    } else if (filter === "mine") {
      result = result.filter((c) => !!user && c.assigned_agent_id === user.id);
    } else if (filter === "unassigned") {
      result = result.filter((c) => !c.assigned_agent_id);
    } else if (filter === "unreplied") {
      // Customer spoke last and the thread isn't closed — waiting on us.
      result = result.filter(
        (c) => c.last_message_sender === "customer" && c.status !== "closed",
      );
    } else if (filter !== "all") {
      result = result.filter((c) => c.status === filter);
    }

    // Contact-based filters (tags via OR logic, exact company match).
    if (selectedTagIds.length > 0 || selectedCompany !== null) {
      result = result.filter((c) =>
        matchesContactFilters(c, {
          tagIds: selectedTagIds,
          company: selectedCompany,
        })
      );
    }

    if (selectedAgentId) {
      result = result.filter((c) => c.assigned_agent_id === selectedAgentId);
    }

    result = result.filter((c) => inRange(c.last_message_at, dateRange));

    if (search.trim()) {
      const q = search.trim().toLowerCase();
      const digits = phoneSearchDigits(search);
      result = result.filter((c) => {
        const name = c.contact?.name?.toLowerCase() ?? "";
        const phone = c.contact?.phone?.toLowerCase() ?? "";
        const lastMsg = c.last_message_text?.toLowerCase() ?? "";
        return name.includes(q) || phone.includes(q) || (!!digits && phone.includes(digits)) || lastMsg.includes(q);
      });
    }

    return result;
  }, [allConversations, filter, search, selectedTagIds, selectedCompany, dateRange, user, selectedAgentId]);

  const toggleTag = useCallback((id: string) => {
    setSelectedTagIds((prev) =>
      prev.includes(id) ? prev.filter((t) => t !== id) : [...prev, id]
    );
  }, []);

  const clearContactFilters = useCallback(() => {
    setSelectedTagIds([]);
    setSelectedCompany(null);
  }, []);

  const hasContactFilters = selectedTagIds.length > 0 || selectedCompany !== null;

  const handleSearchChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      setSearch(e.target.value);
    },
    []
  );

  const handleSelect = useCallback(
    (conv: Conversation) => {
      onSelect(conv);
    },
    [onSelect]
  );

  const activeFilter = FILTER_OPTIONS.find((o) => o.value === filter);

  return (
    // w-full on mobile so the list occupies the whole viewport when it's
    // the single pane showing; fixed 320px on desktop where it shares the
    // row with the thread + contact sidebar.
    <div className="flex h-full w-full min-w-0 flex-col overflow-hidden border-r border-border bg-card lg:w-80">
      {/* Search + Filter */}
      <div className="space-y-2 border-b border-border p-3">
        <div className="relative">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            onChange={handleSearchChange}
            placeholder={t("searchPlaceholder")}
            className="border-border bg-muted pl-9 text-sm text-foreground placeholder-muted-foreground focus:border-primary/50"
          />
        </div>

        <div className="flex flex-wrap items-center gap-1">
          <DropdownMenu>
            <DropdownMenuTrigger className="inline-flex items-center justify-center h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground rounded-md hover:bg-muted">
                {activeFilter?.label ?? t("filterAll")}
                <ChevronDown className="h-3 w-3" />
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="start"
              className="border-border bg-popover"
            >
              {FILTER_OPTIONS.filter((o) => o.value !== "blocked" || canManageMembers).map((opt) => (
                <DropdownMenuItem
                  key={opt.value}
                  onClick={() => setFilter(opt.value)}
                  className={cn(
                    "text-sm",
                    filter === opt.value
                      ? "text-primary"
                      : "text-popover-foreground"
                  )}
                >
                  {opt.label}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>

          {canManageMembers && members.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger
                className={cn(
                  "inline-flex max-w-40 items-center justify-center h-7 gap-1 px-2 text-xs rounded-md hover:bg-muted",
                  selectedAgentId
                    ? "text-primary"
                    : "text-muted-foreground hover:text-foreground"
                )}
              >
                <span className="truncate">
                  {selectedAgentId ? memberName.get(selectedAgentId) ?? t("agent") : t("agent")}
                </span>
                <ChevronDown className="h-3 w-3 shrink-0" />
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="start"
                className="max-h-64 w-60 border-border bg-popover"
              >
                <DropdownMenuItem
                  onClick={() => setSelectedAgentId(null)}
                  className={cn(
                    "text-sm",
                    selectedAgentId === null ? "text-primary" : "text-popover-foreground"
                  )}
                >
                  {t("allAgents")}
                </DropdownMenuItem>
                {members.map((m) => (
                  <DropdownMenuItem
                    key={m.user_id}
                    onClick={() => setSelectedAgentId(m.user_id)}
                    className={cn(
                      "text-sm",
                      selectedAgentId === m.user_id ? "text-primary" : "text-popover-foreground"
                    )}
                  >
                    <span className="flex-1 truncate">{m.name}</span>
                    <span className="ml-2 text-[10px] text-muted-foreground">
                      {t("openChats", { count: chatsPerAgent.get(m.user_id) ?? 0 })}
                    </span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}

          {tags.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger
                className={cn(
                  "inline-flex items-center justify-center h-7 gap-1 px-2 text-xs rounded-md hover:bg-muted",
                  selectedTagIds.length > 0
                    ? "text-primary"
                    : "text-muted-foreground hover:text-foreground"
                )}
              >
                {t("tags")}
                {selectedTagIds.length > 0 && (
                  <span className="flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-bold text-primary-foreground">
                    {selectedTagIds.length}
                  </span>
                )}
                <ChevronDown className="h-3 w-3" />
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="start"
                className="max-h-64 w-56 border-border bg-popover"
              >
                {tags.map((t) => (
                  <DropdownMenuCheckboxItem
                    key={t.id}
                    checked={selectedTagIds.includes(t.id)}
                    onCheckedChange={() => toggleTag(t.id)}
                    className="text-sm text-popover-foreground"
                  >
                    <span className="flex items-center gap-2">
                      <span
                        className="h-2 w-2 shrink-0 rounded-full"
                        style={{ backgroundColor: t.color }}
                      />
                      <span className="truncate">{t.name}</span>
                    </span>
                  </DropdownMenuCheckboxItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}

          {companies.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger
                className={cn(
                  "inline-flex max-w-40 items-center justify-center h-7 gap-1 px-2 text-xs rounded-md hover:bg-muted",
                  selectedCompany
                    ? "text-primary"
                    : "text-muted-foreground hover:text-foreground"
                )}
              >
                <span className="truncate">{selectedCompany ?? t("company")}</span>
                <ChevronDown className="h-3 w-3 shrink-0" />
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="start"
                className="max-h-64 w-56 border-border bg-popover"
              >
                <DropdownMenuItem
                  onClick={() => setSelectedCompany(null)}
                  className={cn(
                    "text-sm",
                    selectedCompany === null
                      ? "text-primary"
                      : "text-popover-foreground"
                  )}
                >
                  {t("allCompanies")}
                </DropdownMenuItem>
                {companies.map((co) => (
                  <DropdownMenuItem
                    key={co}
                    onClick={() => setSelectedCompany(co)}
                    className={cn(
                      "text-sm",
                      selectedCompany === co
                        ? "text-primary"
                        : "text-popover-foreground"
                    )}
                  >
                    <span className="truncate">{co}</span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>

        <DateRangeFilter
          value={dateRange}
          onChange={setDateRange}
          label={t("lastMessage")}
        />

        {hasContactFilters && (
          <div className="flex flex-wrap items-center gap-1">
            {selectedTagIds.map((id) => {
              const tag = tagsById.get(id);
              return (
                <button
                  key={id}
                  onClick={() => toggleTag(id)}
                  className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] text-foreground hover:bg-muted/70"
                >
                  <span
                    className="h-1.5 w-1.5 shrink-0 rounded-full"
                    style={{ backgroundColor: tag?.color ?? "var(--muted-foreground)" }}
                  />
                  <span className="max-w-24 truncate">{tag?.name ?? t("tags")}</span>
                  <X className="h-3 w-3" />
                </button>
              );
            })}
            {selectedCompany && (
              <button
                onClick={() => setSelectedCompany(null)}
                className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] text-foreground hover:bg-muted/70"
              >
                <span className="max-w-24 truncate">{selectedCompany}</span>
                <X className="h-3 w-3" />
              </button>
            )}
            <button
              onClick={clearContactFilters}
              className="px-1 text-[11px] text-muted-foreground hover:text-foreground"
            >
              {t("clearAll")}
            </button>
          </div>
        )}
      </div>

      {/* Conversation Items.
          `min-h-0` is load-bearing: a flex child defaults to
          min-height:auto, so without it this ScrollArea grows to fit
          every conversation instead of shrinking to the remaining
          space — the list then overflows and gets clipped by the
          parent's overflow-hidden with no scrollbar (issue #229). */}
      <ScrollArea className="min-h-0 flex-1">
        {loading ? (
          <div className="flex items-center justify-center py-12">
            <div className="h-5 w-5 animate-spin rounded-full border-2 border-primary border-t-transparent" />
          </div>
        ) : filtered.length === 0 ? (
          <div className="px-4 py-12 text-center">
            <p className="text-sm text-muted-foreground">{t("noConversations")}</p>
          </div>
        ) : (
          <div className="flex flex-col">
            {filtered.map((conv) => (
              <ConversationItem
                key={conv.id}
                conversation={conv}
                isActive={conv.id === activeConversationId}
                onSelect={handleSelect}
                assigneeName={
                  canManageMembers
                    ? conv.assigned_agent_id
                      ? memberName.get(conv.assigned_agent_id) ?? null
                      : t("unassignedShort")
                    : null
                }
                t={t}
              />
            ))}
          </div>
        )}
      </ScrollArea>
    </div>
  );
}

interface ConversationItemProps {
  conversation: Conversation;
  isActive: boolean;
  onSelect: (conversation: Conversation) => void;
  /** Owners/admins: who the chat is assigned to. */
  assigneeName?: string | null;
  t: ReturnType<typeof useTranslations>;
}

function ConversationItem({
  conversation,
  isActive,
  onSelect,
  assigneeName,
  t,
}: ConversationItemProps) {
  const contact = conversation.contact;
  const displayName = contact?.name || formatPhoneDisplay(contact?.phone) || t("unknown");
  const initials = displayName.charAt(0).toUpperCase();

  const handleClick = useCallback(() => {
    onSelect(conversation);
  }, [onSelect, conversation]);

  const timeAgo = conversation.last_message_at
    ? formatDistanceToNow(new Date(conversation.last_message_at), {
        addSuffix: false,
      })
    : "";

  return (
    <button
      onClick={handleClick}
      className={cn(
        "flex w-full items-start gap-3 px-3 py-3 text-left transition-colors hover:bg-muted/50",
        isActive && "border-l-2 border-primary bg-muted/70"
      )}
    >
      {/* Avatar */}
      <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-muted text-sm font-medium text-foreground">
        {contact?.avatar_url ? (
          <img
            src={contact.avatar_url}
            alt={displayName}
            className="h-10 w-10 rounded-full object-cover"
          />
        ) : (
          initials
        )}
      </div>

      {/* Content */}
      <div className="min-w-0 flex-1">
        <div className="flex items-center justify-between gap-2">
          <span className="truncate text-sm font-medium text-foreground">
            {displayName}
          </span>
          <span className="shrink-0 text-[10px] text-muted-foreground">{timeAgo}</span>
        </div>
        <div className="mt-0.5 flex items-center justify-between gap-2">
          <p className="truncate text-xs text-muted-foreground">
            {conversation.last_message_text || t("noMessagesYet")}
          </p>
          <div className="flex shrink-0 items-center gap-1.5">
            {conversation.unread_count > 0 && (
              <span className="flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-bold text-primary-foreground">
                {conversation.unread_count}
              </span>
            )}
            <span
              className={cn(
                "h-2 w-2 rounded-full",
                STATUS_COLORS[conversation.status]
              )}
              title={conversation.status}
            />
          </div>
        </div>
        {/* One line: assignee on the left, tags on the right. */}
        {(assigneeName || (contact?.tags?.length ?? 0) > 0) && (
          <div className="mt-1 flex items-center justify-between gap-2">
            {assigneeName ? (
              <p
                className={cn(
                  "min-w-0 truncate text-[10px]",
                  conversation.assigned_agent_id ? "text-primary/80" : "text-amber-500/80"
                )}
              >
                → {assigneeName}
              </p>
            ) : (
              <span />
            )}
            {(contact?.tags?.length ?? 0) > 0 && (
              <div className="flex min-w-0 shrink justify-end gap-1 overflow-hidden">
                {contact!.tags!.slice(0, MAX_ROW_TAGS).map((tag) => (
                  <span
                    key={tag.id}
                    className="max-w-[6rem] truncate rounded-full px-1.5 py-px text-[10px] font-medium leading-4"
                    style={{ backgroundColor: `${tag.color}26`, color: tag.color }}
                    title={tag.name}
                  >
                    {tag.name}
                  </span>
                ))}
                {contact!.tags!.length > MAX_ROW_TAGS && (
                  <span className="shrink-0 rounded-full bg-muted px-1.5 py-px text-[10px] leading-4 text-muted-foreground">
                    +{contact!.tags!.length - MAX_ROW_TAGS}
                  </span>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </button>
  );
}
