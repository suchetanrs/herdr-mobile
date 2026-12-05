import type { AddressInfo, Socket } from 'node:net';
import path from 'node:path';
import Fastify, { type FastifyInstance, LogController } from 'fastify';
import { ClaudeAccounts } from './accounts/accounts.js';
import { ArchiveStore } from './archive/store.js';
import { AttentionEngine } from './attention/engine.js';
import { AuthLimiter } from './auth/limiter.js';
import { SessionStore } from './auth/sessions.js';
import { stripToken, TokenSource } from './auth/token.js';
import { BatteryMonitor } from './battery/battery.js';
import { ClaudeSettings } from './claude/settings.js';
import { FileClipboard, XclipReader } from './clipboard/clipboard.js';
import { type Config, DEFAULT_LIMITS } from './config.js';
import { CoreClient } from './core/client.js';
import { DiagLimiter, DiagLog } from './diag/log.js';
import { FileBrowser } from './files/browse.js';
import { Health } from './health.js';
import { limitAlert } from './limits/alert.js';
import { type LimitAgent, LimitWatcher } from './limits/watcher.js';
import type { Logger } from './log.js';
import { InPageSink } from './notify/inpage.js';
import { NotifierHub } from './notify/notifier.js';
import { NtfySink } from './notify/ntfy.js';
import { ProgramNames } from './programs.js';
import { FakeScreenAdapter } from './screen/fake.js';
import { LogindScreenAdapter } from './screen/logind.js';
import { ScreenMonitor } from './screen/monitor.js';
import { SeenSync } from './seen/sync.js';
import { markUnread } from './seen/unread.js';
import { InstalledAgents, userShell } from './spaces/agents.js';
import { HerdrApp } from './spaces/app.js';
import { SpaceCreator } from './spaces/create.js';
import { ClaudeSessions } from './spaces/sessions.js';
import { TabCreator } from './spaces/tabs.js';
import { TerminalHub } from './terminal/hub.js';
import { ConversationHub } from './transcripts/hub.js';
import { TranscriptLocator } from './transcripts/locate.js';
import { registerArchiveRoutes } from './transport/archive.js';
import { registerClaudeRoutes } from './transport/claude.js';
import { registerClipboardRoutes } from './transport/clipboard.js';
import { ConversationSession } from './transport/conversation.js';
import { registerDiagRoutes } from './transport/diag.js';
import { longRequests, registerFileRoutes } from './transport/files.js';
import { HostCheck } from './transport/guard.js';
import { frameworkError, registerHttp } from './transport/http.js';
import { ConnectionGate, isLoopback, NetworkListeners, peerMatcher } from './transport/listen.js';
import { StreamLog } from './transport/log.js';
import { registerScreenRoutes } from './transport/screen.js';
import { rawRefusal, registerSecurityHeaders } from './transport/security.js';
import { registerSpaceRoutes } from './transport/spaces.js';
import { registerStatic, webBuildReader } from './transport/static.js';
import { TerminalSession } from './transport/terminal.js';
import { WsTransport } from './transport/ws.js';
import { AgentTimes } from './world/agentTimes.js';
import { SpaceColors } from './world/colors.js';
import { isBusyWord, wordOf } from './world/status.js';
import { WorldStore } from './world/store.js';

export interface Bridge {
  http: FastifyInstance;
  store: WorldStore;
  ws: WsTransport;
  engine: AttentionEngine;
  hub: TerminalHub;
  conversations: ConversationHub;
  seen: SeenSync | null;
  sessions: SessionStore;
  /** Network listeners (non-loopback); their addresses once started. */
  listeners: NetworkListeners;
  /** Starts the core sync and listens; resolves with the listening URL. */
  start(): Promise<string>;
  stop(): Promise<void>;
}

/** Wires the modules together: core -> world -> (patches, attention -> notifiers) -> transport. */
export function createBridge(config: Config): Bridge {
  const limits = { ...DEFAULT_LIMITS, ...config.limits };
  const http = Fastify({
    // Behind `tailscale serve` (loopback): req.ip / req.protocol come from X-Forwarded-*.
    trustProxy: config.trustProxy ? 'loopback' : false,
    // One line per request (every asset, every API poll) floods journald: only at debug.
    logController: new LogController({ disableRequestLogging: !['debug', 'trace'].includes(config.logLevel) }),
    logger: {
      level: config.logLevel,
      serializers: {
        req: (req) => ({ method: req.method, url: stripToken(req.url) }),
      },
      ...(config.logStream ? { stream: config.logStream } : {}),
    },
    // Slow or silent clients can't hold connections: headers within 10 s, the whole request within 15 s.
    connectionTimeout: 0,
    requestTimeout: limits.requestTimeoutMs,
    keepAliveTimeout: limits.keepAliveTimeoutMs,
    maxRequestsPerSocket: 1000,
    bodyLimit: 64 * 1024,
    http: { headersTimeout: limits.headersTimeoutMs, connectionsCheckingInterval: limits.checkIntervalMs, maxHeaderSize: 16 * 1024 },
    frameworkErrors: frameworkError,
    // Malformed requests and timeouts: a minimal answer with the security headers, then the socket is gone.
    clientErrorHandler: (err, socket) => {
      if ((err as NodeJS.ErrnoException).code === 'ECONNRESET' || socket.destroyed) return;
      const code = (err as NodeJS.ErrnoException).code;
      // An upload in progress may take longer than the whole-request timeout; it has its own idle timer.
      if (code === 'ERR_HTTP_REQUEST_TIMEOUT' && longRequests.has(socket as Socket)) return;
      const status = code === 'ERR_HTTP_REQUEST_TIMEOUT' ? 408 : code === 'HPE_HEADER_OVERFLOW' ? 431 : 400;
      if (socket.writable) socket.end(rawRefusal(status));
      setTimeout(() => socket.destroy(), 1000).unref();
    },
  });
  http.server.maxConnections = limits.maxConnections;
  // Node's headers timeout starts at a request's first byte: a connection that never sends one is closed here.
  http.server.on('connection', (sock: Socket) => {
    const timer = setTimeout(() => sock.destroy(), limits.headersTimeoutMs);
    timer.unref();
    sock.once('data', () => clearTimeout(timer));
    sock.once('close', () => clearTimeout(timer));
  });
  const logger = http.log as unknown as Logger;
  if (config.legacyHost) {
    logger.warn(
      { HERDR_MOBILE_HOST: config.legacyHost },
      'HERDR_MOBILE_HOST is no longer used for network access (loopback + Tailscale by default); set HERDR_MOBILE_BIND to add addresses',
    );
  }
  const tokens = new TokenSource(config.configDir, config.token);
  const sessions = new SessionStore({
    dir: config.configDir,
    logger,
    ...(config.sessionIdleMs !== undefined ? { idleMs: config.sessionIdleMs } : {}),
  });
  const gate = new ConnectionGate({
    maxTotal: limits.maxConnections,
    maxPerPeer: limits.maxConnectionsPerPeer,
    allowPeer: peerMatcher(config.allowPeers ?? []),
    logger,
  });
  const limiter =
    config.authMaxFailures === 0
      ? undefined
      : new AuthLimiter({
          ...(config.authMaxFailures !== undefined ? { maxFailures: config.authMaxFailures } : {}),
          ...(config.authBlockMs !== undefined ? { blockMs: config.authBlockMs } : {}),
        });

  const hosts = new HostCheck(config.allowedHosts ?? []);
  const listeners = new NetworkListeners({
    target: http.server,
    gate,
    logger,
    ...(config.bindPollMs !== undefined ? { pollMs: config.bindPollMs } : {}),
    ...(config.ifaces ? { ifaces: config.ifaces } : {}),
  });

  const client = new CoreClient({ socketPath: config.socketPath, logger });
  const transcripts = new TranscriptLocator({
    home: config.home,
    ...(config.transcriptRoots ? { extraRoots: config.transcriptRoots } : {}),
    ...(config.transcriptOverrides ? { overrides: config.transcriptOverrides } : {}),
  });
  let colors: SpaceColors | null = null;
  let times: AgentTimes | null = null;
  let accounts: ClaudeAccounts | null = null;
  let screen: ScreenMonitor | null = null;
  let battery: BatteryMonitor | null = null;
  const withBattery = !!config.powerSupply && config.powerSupply !== 'off';
  let archive: ArchiveStore | null = null;
  const withArchive = !!config.archiveFile && config.archiveFile !== 'off';
  const programNames = new ProgramNames(config.herdrAppDir);
  const store = new WorldStore({
    client,
    logger,
    home: config.home,
    includeUnplaced: config.includeUnplaced,
    ...(config.machinePollMs !== undefined ? { machinePollMs: config.machinePollMs } : {}),
    ...(config.lookingTtlMs !== undefined ? { lookingTtlMs: config.lookingTtlMs } : {}),
    spaceColor: (id) => colors?.get(id) ?? null,
    statusSince: (id, status) => times?.since(id, status) ?? null,
    transcriptOf: (t) => transcripts.locate(t)?.source.path ?? null,
    ...(config.claudeAccounts
      ? { accountOf: (id: string) => accounts?.get(id) ?? null, busyOf: (id: string) => accounts?.busy(id) ?? false }
      : {}),
    agentName: (app) => programNames.name(app),
    ...(config.screen && config.screen !== 'off' ? { screen: () => screen?.state ?? null } : {}),
    ...(withBattery ? { battery: () => battery?.state ?? null } : {}),
    ...(withArchive ? { archived: () => archive?.state ?? { spaces: new Set<string>(), agents: new Set<string>() } } : {}),
  });
  if (withArchive) archive = new ArchiveStore({ file: config.archiveFile as string, onChange: () => store.refresh(), logger });
  if (withBattery) battery = new BatteryMonitor({ root: config.powerSupply as string, onChange: () => store.refresh(), logger });
  if (config.screen && config.screen !== 'off') {
    const adapter =
      config.screen === 'logind' ? new LogindScreenAdapter() : config.screen === 'fake' ? new FakeScreenAdapter() : config.screen;
    screen = new ScreenMonitor({ adapter, onChange: () => store.refresh(), logger });
    if (config.screen === 'fake') logger.info({}, 'screen lock: fake adapter (tests)');
  }
  colors = new SpaceColors(config.herdrAppDir, () => store.refresh(), logger);
  times = new AgentTimes(config.herdrAppDir, () => store.refresh(), logger);
  if (config.claudeAccounts) {
    const scanner = new ClaudeAccounts({
      procRoot: config.procRoot ?? '/proc',
      home: config.home,
      coreSocket: config.socketPath,
      onChange: () => store.refresh(),
      onBackgroundEnd: (ids) => engine.backgroundEnded(ids),
      logger,
    });
    accounts = scanner;
    // A turn ended or began: whether background work runs matters now.
    store.on('transitions', () => scanner.poke());
    // A terminal appearing, exiting or starting/leaving `claude` changes who runs where.
    let shape = '';
    store.on('patch', (_ops, world) => {
      const next = Object.values(world.terminals)
        .filter((t) => t.machine === null)
        .map((t) => `${t.id}:${t.program ?? ''}`)
        .sort()
        .join(',');
      if (next === shape) return;
      shape = next;
      scanner.poke();
    });
  }
  const log = new StreamLog();

  const notifier = new NotifierHub(logger);
  const engine = new AttentionEngine({
    notifier,
    logger,
    doneGraceMs: config.doneGraceMs,
    isSettled: (id) => {
      const t = store.world.terminals[id];
      return !t || (t.seenTurn !== null && t.seenTurn >= t.turn) || t.status !== 'done';
    },
  });

  const hub = new TerminalHub({
    client,
    logger,
    graceMs: config.streamGraceMs,
    customSubmit: (id) => {
      const submit = (store.terminal(id) as { submit?: string | null } | undefined)?.submit;
      return Boolean(submit && submit.toLowerCase() !== 'enter');
    },
    facts: (id) => {
      const t = store.terminal(id);
      return t ? { word: wordOf(t), turn: t.turn ?? 0, cols: t.cols ?? 0, rows: t.rows ?? 0 } : null;
    },
  });

  const conversations = new ConversationHub({
    locate: (id) => {
      const t = store.terminal(id);
      return t ? transcripts.locate(t) : 'gone';
    },
    logger,
    ...(config.transcriptPollMs ? { pollMs: config.transcriptPollMs } : {}),
  });
  store.on('patch', () => conversations.refresh());
  store.on('patch', () => hub.refreshSizes());

  const writeSeen = async (id: string, turn: number) => {
    await client.call('terminal.label', { terminal: id, labels: { 'herdr.seen': String(turn) } });
  };
  const isLive = (id: string) => store.terminal(id)?.state === 'live';
  const seen = config.seenSync
    ? new SeenSync({ world: () => store.world, looking: () => store.lookingIds(), isLive, write: writeSeen, logger })
    : null;
  if (seen) {
    store.on('looking', () => seen.update());
    store.on('patch', () => seen.update());
  }

  const webBuild = webBuildReader(config.webDir);
  const ws = new WsTransport({
    sessions,
    log,
    world: () => store.world,
    recentAlerts: () => engine.recent,
    onLooking: (clientId, ids) => store.setLooking(clientId, ids),
    onMarkUnread: (id) => markUnread({ world: () => store.world, isLive, write: writeSeen }, id),
    terminals: (sink) => new TerminalSession({ hub, logger }, sink),
    conversations: (send) => new ConversationSession({ hub: conversations, logger }, send),
    heartbeatMs: config.heartbeatMs,
    webBuild,
    logger,
    hosts,
    maxPerPeer: limits.maxWsPerPeer,
    addressOf: (req) => clientAddress(req.socket.remoteAddress, req.headers['x-forwarded-for'], config.trustProxy === true),
  });
  sessions.on('revoke', (ids) => ws.closeDevices(ids));
  notifier.add(new InPageSink((alert) => ws.publish(log.alert(alert))));
  if (config.ntfy) {
    notifier.add(new NtfySink({ config: config.ntfy, isLooking: (id) => store.lookingIds().has(id), logger }));
    logger.info({ server: new URL(config.ntfy.server).host, private: config.ntfy.private === true }, 'ntfy notifications on');
  }
  // WebPushSink (notify/webpush.ts) registers here once HTTPS is set up.

  store.on('patch', (ops) => ws.publish(log.patch(ops)));
  store.on('transitions', (t) => engine.onTransitions(t));

  // Claude limits / logout: one alert per login (account name + plan, else its config file, else the agent).
  const limitAgents = (): LimitAgent[] =>
    Object.values(store.world.terminals)
      .filter((t) => t.machine === null && (t.app === 'claude-code' || t.program === 'claude'))
      .map((t) => {
        const a = t.account;
        const key = a && a.name !== '?' ? `account:${a.name}|${a.plan}` : `config:${accounts?.configOf(t.id) ?? t.id}`;
        return { id: t.id, transcript: t.transcript, key };
      });
  const limitWatch = config.limitAlerts
    ? new LimitWatcher({
        agents: limitAgents,
        onLimit: (e) => engine.raise(limitAlert(e, Date.now())),
        screen: async (id) => {
          const up = hub.upstream(id);
          return up ? up.screen() : null;
        },
        logger,
      })
    : null;
  if (limitWatch) {
    store.on('transitions', (ts) => {
      const ended = new Set(ts.filter((t) => isBusyWord(t.prev) && !isBusyWord(t.next)).map((t) => t.terminalId));
      if (ended.size) void limitWatch.turnEnded(limitAgents().filter((a) => ended.has(a.id)));
    });
  }

  const health = new Health({ client, world: () => store.world, clients: () => ws.clientCount, webBuild });
  registerSecurityHeaders(http);
  registerHttp(http, {
    tokens,
    sessions,
    world: () => store.world,
    seq: () => log.seq,
    serverId: ws.serverId,
    health: () => health.report(),
    hosts,
    logger,
    ...(limiter ? { limiter } : {}),
  });
  const shell = userShell();
  const herdrApp = new HerdrApp(config.herdrAppDir);
  const creator = new SpaceCreator({
    core: client,
    store,
    app: herdrApp,
    installed: config.installedAgents ?? new InstalledAgents(shell),
    home: config.home,
    herdrAppDir: config.herdrAppDir,
    shell,
    logger,
  });
  const tabs = new TabCreator({
    core: client,
    store,
    app: herdrApp,
    offers: () => creator.offers(),
    sessions: new ClaudeSessions({ home: config.claudeHome ?? config.home, coreSocket: config.socketPath }),
    home: config.home,
    logger,
  });
  registerSpaceRoutes(http, { creator, tabs, home: config.home });
  registerClaudeRoutes(http, {
    settings: new ClaudeSettings({ terminal: (id) => store.world.terminals[id], exclusive: (id, run) => hub.exclusive(id, run) }),
  });
  const diagFile = config.diagFile ?? path.join(config.configDir, 'diag.jsonl');
  registerFileRoutes(http, {
    browser: new FileBrowser({
      home: config.home,
      // The bridge's own config (token, sessions, env) wherever it is, and the default place too.
      privateDirs: [config.configDir, path.join(config.home, '.config', 'herdr-mobile')],
      privateFiles: [diagFile],
    }),
    logger,
  });
  registerDiagRoutes(http, {
    log: new DiagLog(diagFile),
    limiter: new DiagLimiter(),
    build: webBuild,
    logger,
  });
  if (screen) registerScreenRoutes(http, { monitor: screen });
  if (archive) registerArchiveRoutes(http, { archive, world: () => store.world, knows: (k, id) => store.knows(k, id), logger });
  const clip = config.clipboard;
  if (clip && clip !== 'off') {
    const reader = clip === 'xclip' ? new XclipReader() : typeof clip === 'string' ? new FileClipboard(clip.slice(5)) : clip;
    registerClipboardRoutes(http, { reader, logger });
  }
  registerStatic(http, config.webDir);
  ws.attach(http.server);

  return {
    http,
    store,
    ws,
    engine,
    hub,
    conversations,
    seen,
    sessions,
    listeners,
    async start() {
      colors?.start();
      times?.start();
      accounts?.start();
      limitWatch?.start();
      screen?.start();
      battery?.start();
      await archive?.start();
      store.start();
      // The HTTP server itself listens on loopback only; every other address is a gated network listener.
      const host = isLoopback(config.host) ? config.host : '127.0.0.1';
      const url = await http.listen({ host, port: config.port });
      const port = (http.server.address() as AddressInfo).port;
      hosts.setBound([host], port);
      listeners.onChange((addresses) => {
        hosts.setBound(addresses, port);
        logger.info({ addresses, port }, 'listening on');
      });
      await listeners.start(config.bind ?? [], host, port);
      hosts.setBound(listeners.addresses, port);
      return url;
    },
    async stop() {
      engine.stop();
      seen?.stop();
      colors?.stop();
      times?.stop();
      accounts?.stop();
      limitWatch?.stop();
      screen?.stop();
      battery?.stop();
      archive?.stop();
      ws.close();
      hub.stop();
      conversations.stop();
      store.stop();
      sessions.flush();
      await listeners.stop();
      await http.close();
    },
  };
}

/**
 * The peer's address; behind a trusted loopback proxy, the rightmost X-Forwarded-For entry that isn't
 * loopback (the one the proxy itself added; entries left of it are whatever the client claimed).
 */
export function clientAddress(remote: string | undefined, forwarded: string | string[] | undefined, trustProxy: boolean): string {
  const peer = remote ?? '';
  if (!trustProxy || !isLoopback(peer) || !forwarded) return peer;
  const hops = (Array.isArray(forwarded) ? forwarded.join(',') : forwarded)
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
  for (let i = hops.length - 1; i >= 0; i--) {
    const hop = hops[i] as string;
    if (!isLoopback(hop)) return hop;
  }
  return peer;
}
