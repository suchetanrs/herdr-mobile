import type { ConversationMeta, ConvItem, NoticeItem, SubagentInfo, TerminalView, ThinkingItem, UserItem } from '@herdr-mobile/protocol';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Icon, type IconName } from '../components/Icon';
import { useNow, useServices } from '../hooks/app';
import { copyText } from '../lib/copy';
import { speech } from '../lib/speech';
import type { Conversation, ConversationState } from './client';
import { DrivingBar, type DrivingControls, type LatestMessage } from './DrivingBar';
import { Markdown } from './Markdown';
import { SpeakButton, SpeechDock, useSpeech, useSpeechHighlight } from './ReadAloud';
import { type SubagentLink, ToolCard } from './ToolCard';
import '../styles/conversation.css';

export function useConversation(
  terminalId: string,
  subagent: string | null = null,
): { conv: Conversation | null; state: ConversationState | null } {
  const { conversations } = useServices();
  const [conv, setConv] = useState<Conversation | null>(null);
  useEffect(() => {
    const c = conversations.open(terminalId, subagent);
    setConv(c);
    return () => c.close();
  }, [conversations, terminalId, subagent]);
  const state = useSyncExternalStore(
    useCallback((l: () => void) => (conv ? conv.subscribe(l) : () => {}), [conv]),
    () => conv?.get() ?? null,
  );
  return { conv, state };
}

export function formatDuration(ms: number): string {
  if (ms < 9950) return `${(Math.max(0, ms) / 1000).toFixed(1)}s`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

const clock = (ts: number | null) => (ts ? new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '');

function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [done, setDone] = useState<'ok' | 'failed' | null>(null);
  return (
    <>
      <button
        type="button"
        className="msg-act"
        onClick={async () => {
          setDone((await copyText(text)) ? 'ok' : 'failed');
          setTimeout(() => setDone(null), 1500);
        }}
        aria-label={label}
        title={label}
      >
        <Icon name={done === 'ok' ? 'check' : 'copy'} size={13} />
      </button>
      {done && (
        <span className="msg-copied" role="status">
          {done === 'ok' ? 'Copied' : 'Couldn’t copy'}
        </span>
      )}
    </>
  );
}

function UserBubble({ it }: { it: UserItem }) {
  if (it.source !== 'prompt') {
    return (
      <div className="msg-user cmd">
        <span className="cmd-chip">
          {it.source === 'shell' && <span className="cmd-bang">!</span>}
          {it.text}
        </span>
      </div>
    );
  }
  return (
    <div className="msg-user">
      <div className="bubble">
        {it.images > 0 && (
          <span className="bubble-img">
            {it.images === 1 ? '1 image' : `${it.images} images`}
            {it.text ? ' · ' : ''}
          </span>
        )}
        {it.text}
        {it.truncated && <span className="clip-note"> (clipped)</span>}
      </div>
      <div className="msg-meta">{clock(it.ts)}</div>
    </div>
  );
}

function Thinking({ it }: { it: ThinkingItem }) {
  const label = it.durationMs ? `Thought for ${formatDuration(it.durationMs)}` : 'Thinking';
  if (!it.text.trim()) {
    return (
      <div className="thinking bare">
        <Icon name="sparkles" size={12} />
        {label}
      </div>
    );
  }
  return (
    <details className="thinking">
      <summary>
        <Icon name="sparkles" size={12} />
        {label}
        <Icon name="chevron-right" size={11} className="thinking-chev" />
      </summary>
      <div className="thinking-text">{it.text}</div>
    </details>
  );
}

const NOTICE_ICON: Record<NoticeItem['notice'], IconName> = {
  compact: 'layers',
  interrupt: 'ban',
  task: 'bell',
  message: 'mail',
  output: 'corner-down-right',
  error: 'alert',
  turn: 'clock',
  recap: 'history',
  info: 'circle-help',
};

function Notice({ it }: { it: NoticeItem }) {
  if (it.notice === 'turn') {
    return (
      <div className="turn-end">
        <span>
          {it.durationMs ? `Worked for ${formatDuration(it.durationMs)}` : 'Done'}
          {it.ts ? ` · ${clock(it.ts)}` : ''}
        </span>
      </div>
    );
  }
  if (it.notice === 'output') {
    return <pre className="cmd-out">{it.text}</pre>;
  }
  const body = (
    <>
      <Icon name={NOTICE_ICON[it.notice]} size={12} />
      <span className="notice-text">{it.notice === 'recap' ? `Recap: ${it.text}` : it.text}</span>
    </>
  );
  if (it.detail) {
    return (
      <details className={`notice n-${it.notice}`}>
        <summary>
          {body}
          <Icon name="chevron-right" size={11} className="thinking-chev" />
        </summary>
        <Markdown text={it.detail} className="md-sm notice-detail" />
      </details>
    );
  }
  return <div className={`notice n-${it.notice}`}>{body}</div>;
}

const Row = memo(function Row({
  it,
  cwd,
  waiting,
  reply,
  replyId,
  owner,
  sub,
}: {
  it: ConvItem;
  cwd: string | null;
  waiting: boolean;
  /** The last text of a message carries the whole message, to copy and read aloud. */
  reply: string | null;
  /** The message this text belongs to (its last text's id), for the read-aloud highlight. */
  replyId: string | undefined;
  owner: string;
  /** Agent cards: the subagent the call started (undefined: not an agent card, or the list isn't known). */
  sub: SubagentLink | undefined;
}) {
  switch (it.kind) {
    case 'user':
      return <UserBubble it={it} />;
    case 'assistant':
      return (
        <div className="msg-agent" data-reply={replyId}>
          <Markdown text={it.text} />
          {(reply !== null || it.truncated) && (
            <div className="msg-actions">
              {reply !== null && <CopyButton text={reply} label="Copy the reply" />}
              {reply !== null && <SpeakButton owner={owner} replyId={it.id} text={reply} />}
              {it.truncated && <span className="clip-note">Clipped: the terminal has all of it.</span>}
            </div>
          )}
        </div>
      );
    case 'thinking':
      return <Thinking it={it} />;
    case 'tool':
      return <ToolCard t={it} cwd={cwd} waiting={waiting} sub={sub} />;
    case 'notice':
      return <Notice it={it} />;
  }
});

/**
 * For each message (a run of the agent's texts with nothing else between them; a tool call, thinking, notice or prompt
 * ends it): its last text's id -> the message's text, and each of its texts' ids -> that last id. One Claude turn
 * holds several messages ("Got it. ...", tool calls, the answer); copy and read aloud act on one message only.
 */
function replies(items: readonly ConvItem[]): { text: Map<string, string>; of: Map<string, string> } {
  const text = new Map<string, string>();
  const of = new Map<string, string>();
  let texts: string[] = [];
  let ids: string[] = [];
  const close = () => {
    const last = ids[ids.length - 1];
    if (last) {
      text.set(last, texts.join('\n\n'));
      for (const id of ids) of.set(id, last);
    }
    texts = [];
    ids = [];
  };
  for (const it of items) {
    if (it.kind !== 'assistant') close();
    else {
      texts.push(it.text);
      ids.push(it.id);
    }
  }
  close();
  return { text, of };
}

function shownItem(it: ConvItem): boolean {
  if (it.kind === 'thinking') return Boolean(it.text.trim() || it.durationMs);
  return true;
}

function modelName(m: string): string {
  return m.replace(/^claude-/, '').replace(/-\d{8}$/, '');
}

function MetaBar({ meta, name }: { meta: ConversationMeta; name: string }) {
  const parts: string[] = [];
  if (meta.model) parts.push(modelName(meta.model));
  if (meta.contextTokens) parts.push(`${Math.round(meta.contextTokens / 1000)}k context`);
  if (meta.costUsd != null && meta.costUsd > 0) parts.push(`$${meta.costUsd.toFixed(2)}`);
  if (!meta.title && parts.length === 0) return null;
  return (
    <div className="conv-meta">
      {meta.title && meta.title !== name && <span className="conv-title">{meta.title}</span>}
      <span className="conv-facts">{parts.join(' · ')}</span>
    </div>
  );
}

function Working({ since, onStop }: { since: number | null; onStop?: (() => void) | undefined }) {
  const now = useNow(1000);
  return (
    <div className="working-row" aria-live="polite">
      <span className="working-dots" aria-hidden="true">
        <i />
        <i />
        <i />
      </span>
      <span className="working-text">Working{since ? ` · ${formatDuration(now - since)}` : '…'}</span>
      {onStop && (
        <button type="button" className="stop-btn" onClick={onStop} title="Press Esc in the terminal (interrupts the agent)">
          <Icon name="stop" size={12} />
          Stop
        </button>
      )}
    </div>
  );
}

/** A subagent's name: its description, else its type. */
export function subagentLabel(info: SubagentInfo | undefined): string {
  return info?.description || (info?.agentType ? `${info.agentType} subagent` : 'Subagent');
}

/** Agent tool card -> the subagent it started: by the call id in its meta, else by the agentId in the call's result. */
export function subagentOf(it: ConvItem, list: readonly SubagentInfo[]): SubagentInfo | null {
  if (it.kind !== 'tool' || it.input.type !== 'agent') return null;
  const agentId = it.result?.agentId;
  return list.find((s) => s.toolUseId === it.id) ?? (agentId ? list.find((s) => s.agentId === agentId) : undefined) ?? null;
}

function SubagentHeader({
  chain,
  list,
  onBack,
  onCrumb,
}: {
  chain: string[];
  list: readonly SubagentInfo[];
  onBack: () => void;
  onCrumb: (depth: number) => void;
}) {
  const byId = new Map(list.map((s) => [s.agentId, s]));
  const here = byId.get(chain[chain.length - 1] ?? '');
  return (
    <div className="sub-head">
      <button type="button" className="sub-back" onClick={onBack} aria-label="Back to the parent conversation" title="Back">
        <Icon name="chevron-left" size={16} />
      </button>
      <div className="sub-titles">
        <div className="sub-title">
          {here?.status === 'running' && <span className="sub-dot" title="Working" />}
          <span className="truncate">{here ? `Subagent: ${subagentLabel(here)}` : 'Subagent'}</span>
        </div>
        <nav className="sub-crumbs" aria-label="Subagent path">
          <button type="button" onClick={() => onCrumb(0)}>
            Main chat
          </button>
          {chain.slice(0, -1).map((id, i) => (
            <span key={id}>
              <Icon name="chevron-right" size={10} />
              <button type="button" onClick={() => onCrumb(i + 1)}>
                {subagentLabel(byId.get(id))}
              </button>
            </span>
          ))}
        </nav>
      </div>
    </div>
  );
}

/**
 * Screen 3's Conversation tab: the agent's transcript as a chat, live.
 * Follows the end while you're at the end; scrolling up stops that and shows
 * a jump-to-latest pill; older turns load as you reach the top.
 */
export function ConversationView({
  t,
  onStop,
  onShowTerminal,
  onOpenSubagent,
  subagent,
  driving,
}: {
  t: TerminalView;
  /** Interrupt the agent (Esc). */
  onStop: () => void;
  onShowTerminal: () => void;
  /** An agent card's Open: show that subagent's conversation. */
  onOpenSubagent?: (agentId: string) => void;
  /**
   * A subagent's conversation (read only) instead of the agent's own: `chain` = the subagents opened, outermost
   * first (this one last); `onCrumb(0)` = back to the main chat, `onCrumb(i)` = to chain[i - 1].
   */
  subagent?: { chain: string[]; onBack: () => void; onCrumb: (depth: number) => void };
  /** Driving mode is on: its big buttons at the top (the main chat only). */
  driving?: DrivingControls | undefined;
}) {
  const agentId = subagent ? (subagent.chain[subagent.chain.length - 1] ?? null) : null;
  const { conv, state } = useConversation(t.id, agentId);
  // Speech and its highlight belong to one view: the main chat and each subagent's are separate.
  const owner = agentId ? `${t.id}/${agentId}` : t.id;
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const anchor = useRef(0);
  const prevFirst = useRef<string | null>(null);
  const prevCount = useRef(0);
  const prevEpoch = useRef(-1);
  const [away, setAway] = useState(false);
  const [unread, setUnread] = useState(0);
  const spoken = useSpeech();
  useSpeechHighlight(spoken, owner, content, scroller);
  // Reading stops (paused, resumable at the same sentence) when this view goes or the page is hidden.
  useEffect(() => {
    const hidden = () => {
      if (document.visibilityState === 'hidden') speech.suspend(owner);
    };
    const gone = () => speech.suspend(owner);
    document.addEventListener('visibilitychange', hidden);
    window.addEventListener('pagehide', gone);
    return () => {
      document.removeEventListener('visibilitychange', hidden);
      window.removeEventListener('pagehide', gone);
      speech.suspend(owner);
    };
  }, [owner]);

  const items = useMemo(() => (state?.items ?? []).filter(shownItem), [state?.items]);
  const replyText = useMemo(() => replies(items), [items]);
  const latest = useMemo((): LatestMessage | null => {
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (it?.kind !== 'assistant') continue;
      const key = replyText.of.get(it.id);
      const text = key ? replyText.text.get(key) : undefined;
      return key && text !== undefined ? { key, text } : null;
    }
    return null;
  }, [items, replyText]);
  const subagents = state?.subagents ?? null;
  const self = agentId ? subagents?.find((s) => s.agentId === agentId) : undefined;
  const working = agentId ? self?.status === 'running' : t.status === 'working' || t.word === 'working';
  const blocked = !agentId && (t.status === 'blocked' || t.word === 'blocked');
  const links = useMemo(() => {
    const out = new Map<string, SubagentLink>();
    if (!subagents) return out;
    for (const it of items) {
      if (it.kind !== 'tool' || it.input.type !== 'agent') continue;
      const info = subagentOf(it, subagents);
      out.set(it.id, info ? { info, onOpen: onOpenSubagent ? () => onOpenSubagent(info.agentId) : null } : { info: null, onOpen: null });
    }
    return out;
  }, [items, subagents, onOpenSubagent]);
  const waitingId = useMemo(() => {
    if (!blocked) return null;
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (it?.kind === 'tool') return it.result ? null : it.id;
      if (it?.kind === 'user') return null;
    }
    return null;
  }, [blocked, items]);

  const toEnd = useCallback((smooth = false) => {
    const el = scroller.current;
    if (!el) return;
    stick.current = true;
    setAway(false);
    setUnread(0);
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
  }, []);

  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    const fromEnd = el.scrollHeight - el.scrollTop - el.clientHeight;
    anchor.current = el.scrollHeight - el.scrollTop;
    stick.current = fromEnd < 48;
    setAway(fromEnd > 240);
    if (stick.current) setUnread(0);
    if (el.scrollTop < 600) conv?.loadOlder();
  };

  // Keep the place: follow the end, or hold still while older items are put above.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || !state) return;
    const first = items[0]?.id ?? null;
    if (state.epoch !== prevEpoch.current) {
      prevEpoch.current = state.epoch;
      stick.current = true;
      el.scrollTop = el.scrollHeight;
    } else if (prevFirst.current !== null && first !== prevFirst.current && items.length > prevCount.current) {
      el.scrollTop = el.scrollHeight - anchor.current;
    } else if (stick.current) {
      el.scrollTop = el.scrollHeight;
    } else if (items.length > prevCount.current) {
      const added = items.length - prevCount.current;
      setUnread((n) => n + added);
    }
    prevFirst.current = first;
    prevCount.current = items.length;
    anchor.current = el.scrollHeight - el.scrollTop;
    // Not enough to scroll yet: fetch more history right away.
    if (el.scrollHeight <= el.clientHeight + 80) conv?.loadOlder();
  }, [items, state, conv]);

  // Late layout (code highlighting, a card opening at the end, the keyboard): stay at the end if we were there.
  const shown = state?.status === 'live' || (state?.status === 'error' && state.items.length > 0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-attach when the list is (re)drawn.
  useEffect(() => {
    const el = scroller.current;
    const inner = content.current;
    if (!el || !inner || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (stick.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(inner);
    ro.observe(el);
    return () => ro.disconnect();
  }, [shown]);

  const head = subagent ? (
    <SubagentHeader chain={subagent.chain} list={subagents ?? []} onBack={subagent.onBack} onCrumb={subagent.onCrumb} />
  ) : null;
  if (!state || state.status === 'loading') {
    return (
      <div className="conv">
        {head}
        <div className="conv-loading">
          <Icon name="spinner" size={16} spin />
          {agentId ? 'Loading the subagent’s conversation…' : 'Loading the conversation…'}
        </div>
      </div>
    );
  }
  if (state.status === 'none' || state.status === 'gone' || (state.status === 'error' && state.items.length === 0)) {
    return (
      <div className={agentId ? 'conv' : 'conv-empty-wrap'}>
        {head}
        <div className="conversation-empty">
          <Icon name="message" size={28} />
          <h3>
            {state.status === 'error'
              ? 'Couldn’t load the conversation'
              : agentId && state.status === 'none'
                ? 'History not available'
                : 'No conversation to show'}
          </h3>
          <p>
            {state.status === 'error'
              ? (state.error ?? 'The bridge could not read the transcript.')
              : state.status === 'gone'
                ? 'This terminal is gone.'
                : agentId
                  ? 'The bridge can’t find a transcript for this subagent.'
                  : 'This agent has no transcript the bridge can read (only Claude Code’s, for now).'}
          </p>
          {!agentId && (
            <button type="button" className="btn" onClick={onShowTerminal}>
              <Icon name="terminal" size={13} />
              Show the terminal
            </button>
          )}
        </div>
      </div>
    );
  }

  const docked = spoken.owner === owner && spoken.key !== null;
  return (
    <div className={`conv${docked ? ' speaking' : ''}`}>
      {head}
      {driving && !agentId && <DrivingBar terminalId={t.id} owner={owner} latest={latest} controls={driving} />}
      <MetaBar meta={agentId ? { model: state.meta.model ?? null } : state.meta} name={t.name ?? t.title} />
      <div className="conv-scroll" ref={scroller} onScroll={onScroll}>
        <div className="conv-list" ref={content}>
          {state.before !== null ? (
            <button type="button" className="conv-older" disabled={state.loadingOlder} onClick={() => conv?.loadOlder()}>
              {state.loadingOlder ? <Icon name="spinner" size={12} spin /> : <Icon name="history" size={12} />}
              {state.loadingOlder ? 'Loading earlier messages…' : 'Load earlier messages'}
            </button>
          ) : (
            <div className="conv-start">{agentId ? 'Start of this subagent' : 'Start of this session'}</div>
          )}
          {items.length === 0 && !working && (
            <div className="conv-quiet">{agentId ? 'Nothing here yet.' : 'Nothing here yet. Send a message below.'}</div>
          )}
          {items.map((it) => (
            <div key={it.id} className={`row row-${it.kind}${it.kind === 'notice' ? ` row-n-${it.notice}` : ''}`}>
              <Row
                it={it}
                cwd={t.cwd}
                waiting={it.id === waitingId}
                reply={replyText.text.get(it.id) ?? null}
                replyId={replyText.of.get(it.id)}
                owner={owner}
                sub={links.get(it.id)}
              />
            </div>
          ))}
          {working && <Working since={agentId ? null : t.statusMs} onStop={agentId ? undefined : onStop} />}
          {blocked && !waitingId && (
            <div className="working-row blocked">
              <Icon name="circle-help" size={13} />
              <span className="working-text">Waiting for your answer below</span>
            </div>
          )}
        </div>
      </div>
      {away && (
        <button type="button" className="jump-pill" onClick={() => toEnd(true)}>
          <Icon name="arrow-down" size={13} />
          {unread > 0 ? `${unread} new` : 'Latest'}
        </button>
      )}
      {state.stale && <div className="conv-stale">Reconnecting… showing what was loaded</div>}
      {docked && <SpeechDock s={spoken} />}
    </div>
  );
}
