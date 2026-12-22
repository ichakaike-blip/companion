import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';

import 'client.dart';
import 'models.dart';
import 'settings.dart';

enum Conn { idle, connecting, connected, offline, unauthorized, error }

/// Connection, pickers and session list for the Coding tab. One per tab; the open session is a [SessionState].
class CodingController extends ChangeNotifier {
  CodingController({CodingClient Function(Uri base)? clientFactory, Future<Uri> Function()? loadEndpoint, Future<void> Function(Uri)? saveEndpoint})
    : _factory = clientFactory ?? ((b) => CodingClient(b)),
      _load = loadEndpoint ?? CodingSettings.load,
      _save = saveEndpoint ?? CodingSettings.save;

  static const preferredAgent = 'kiro';
  static const preferredModel = 'claude-opus-5.5';

  final CodingClient Function(Uri) _factory;
  final Future<Uri> Function() _load;
  final Future<void> Function(Uri) _save;

  Uri? endpoint;
  CodingClient? _client;
  CodingClient? get client => _client;

  Conn conn = Conn.idle;
  String? connError;
  bool? healthOk;
  CodingUser? user;
  List<Project> projects = const [];
  List<Agent> agents = const [];
  List<Session> sessions = const [];
  String? projectId;
  String? agentId;
  String? modelId;
  List<AgentUsage>? usage;
  Map<String, dynamic>? gpt;
  String? pricedSessionId;
  String? usageError;
  bool usageLoading = false;
  int _usageGeneration = 0;
  Future<void> loadUsage({bool fresh = false, String? sessionId}) async {
    final c = _client;
    if (c == null) return;
    final token = ++_usageGeneration;
    final scope = sessionId ?? open?.sessionId;
    usageLoading = true;
    _notify();
    try {
      final report = await c.usage(fresh: fresh, sessionId: scope);
      if (token != _usageGeneration) return;
      usage = report.agents;
      gpt = report.gpt;
      pricedSessionId = scope;
      usageError = null;
    } on CodingException catch (e) {
      if (token != _usageGeneration) return;
      usageError = e.message;
    } finally {
      if (token == _usageGeneration) {
        usageLoading = false;
        _notify();
      }
    }
  }
  /// Permission mode for the next new session.
  PermissionMode mode = PermissionMode.ask;

  List<ResultItem>? results;
  String? resultsError;

  SessionState? open;
  bool _disposed = false;
  int _attempt = 0; // only the newest connect() may update state

  Project? get project => projects.where((p) => p.id == projectId).firstOrNull;
  Agent? get agent => agents.where((a) => a.id == agentId).firstOrNull;

  void _notify() {
    if (!_disposed) notifyListeners();
  }

  Future<void> start() async {
    endpoint ??= await _load();
    await connect();
  }

  Future<void> connect() async {
    final mine = ++_attempt;
    final base = endpoint ?? await _load();
    endpoint = base;
    _client?.close();
    final c = _client = _factory(base);
    conn = Conn.connecting;
    connError = null;
    healthOk = null;
    _notify();
    try {
      final b = await c.bootstrap();
      if (mine != _attempt || _disposed) return;
      user = b.user;
      projects = b.projects;
      agents = b.agents;
      sessions = _sorted(b.sessions);
      if (b.lastMode != null) mode = PermissionMode.of(b.lastMode);
      _pickDefaults();
      conn = Conn.connected;
      healthOk = true;
    } on CodingException catch (e) {
      if (mine != _attempt || _disposed) return;
      connError = e.message;
      conn = e.offline ? Conn.offline : (e.unauthorized ? Conn.unauthorized : Conn.error);
      // Tells "service down" apart from "not allowed": health is public and has no private data.
      try {
        healthOk = await c.health();
      } catch (_) {
        healthOk = false;
      }
    }
    _notify();
  }

  /// Saves a new endpoint and reconnects. The old in-memory session is dropped with the old client.
  Future<void> setEndpoint(Uri u) async {
    await closeSession();
    endpoint = u;
    await _save(u);
    user = null;
    projects = const [];
    agents = const [];
    sessions = const [];
    results = null;
    await connect();
  }

  List<Session> _sorted(List<Session> s) {
    final l = [...s];
    l.sort((a, b) => (b.updatedAt ?? b.createdAt ?? DateTime(0)).compareTo(a.updatedAt ?? a.createdAt ?? DateTime(0)));
    return l;
  }

  void _pickDefaults() {
    if (project == null) {
      projectId = (projects.where((p) => p.reason == null).firstOrNull ?? projects.firstOrNull)?.id;
    }
    if (agent == null) {
      final a = agents.where((a) => a.id == preferredAgent && a.available).firstOrNull ?? agents.where((a) => a.available).firstOrNull ?? agents.firstOrNull;
      agentId = a?.id;
      modelId = null;
    }
    final a = agent;
    if (a != null && (modelId == null || !a.models.any((m) => m.id == modelId))) modelId = defaultModelFor(a);
  }

  static String defaultModelFor(Agent a) {
    if (a.id == preferredAgent && a.models.any((m) => m.id == preferredModel)) return preferredModel;
    if (a.models.any((m) => m.id == a.defaultModel)) return a.defaultModel;
    return a.models.firstOrNull?.id ?? a.defaultModel;
  }

  void pickProject(String id) {
    projectId = id;
    _notify();
  }

  void pickAgent(String id) {
    agentId = id;
    final a = agent;
    modelId = a == null ? null : defaultModelFor(a);
    _notify();
  }

  void pickModel(String id) {
    modelId = id;
    _notify();
  }

  /// Makes a new project on the VM and selects it for the next session. Returns a note for GitHub, or null.
  Future<String?> createProject(String name, {bool github = false}) async {
    final c = _client;
    if (c == null) throw const CodingException(0, 'Not connected.');
    final (p, url, err) = await c.createProject(name.trim(), github: github);
    projects = [...projects.where((x) => x.id != p.id), p]..sort((a, b) => a.name.toLowerCase().compareTo(b.name.toLowerCase()));
    projectId = p.id;
    _notify();
    if (err != null) return 'Project created on the VM, but GitHub said: $err';
    if (url != null) return 'Created, with a private GitHub repo: $url';
    return null;
  }
  void pickMode(PermissionMode m) {
    mode = m;
    _notify();
  }

  /// A session's mode changed (from its screen); keep the list and the next-session default in step.
  void sessionModeChanged(Session s) {
    mode = PermissionMode.of(s.mode);
    sessions = [for (final x in sessions) x.id == s.id ? s : x];
    _notify();
  }

  Future<void> refresh() async {
    final c = _client;
    if (c == null || conn != Conn.connected) return connect();
    try {
      final r = await Future.wait([c.sessions(), c.projects(), c.agents()]);
      sessions = _sorted(r[0] as List<Session>);
      projects = r[1] as List<Project>;
      agents = r[2] as List<Agent>;
      _pickDefaults();
    } on CodingException catch (e) {
      connError = e.message;
      if (e.offline) conn = Conn.offline;
    }
    _notify();
  }

  Future<Session> createSession({String? title, bool worktree = false}) async {
    final c = _client;
    if (c == null || projectId == null || agentId == null || modelId == null) {
      throw const CodingException(400, 'Pick a project, agent and model first.');
    }
    final s = await c.createSession(project: projectId!, agent: agentId!, model: modelId!, title: title, worktree: worktree, mode: mode.wire);
    sessions = _sorted([s, ...sessions.where((x) => x.id != s.id)]);
    _notify();
    return s;
  }

  Future<void> loadResults() async {
    final c = _client;
    if (c == null) return;
    try {
      results = await c.results();
      resultsError = null;
    } on CodingException catch (e) {
      resultsError = e.message;
    }
    _notify();
  }

  /// Opens a session: loads its history, then follows live events.
  SessionState openSession(String id) {
    final c = _client;
    if (c == null) throw const CodingException(0, 'Not connected.');
    if (open?.sessionId == id) return open!;
    open?.close();
    final s = open = SessionState(c, id, initial: sessions.where((x) => x.id == id).firstOrNull);
    s.onModeChanged = sessionModeChanged;
    s.start();
    unawaited(loadUsage(sessionId: id));
    return s;
  }

  Future<void> closeSession() async {
    final s = open;
    open = null;
    s?.close();
    if (conn == Conn.connected) unawaited(refresh());
  }

  /// App went to the background: drop the live connection (Android may kill it anyway).
  void pause() => open?.pause();

  /// Back in the foreground: reconnect what was dropped, without resending anything.
  void resume() {
    if (conn == Conn.offline || conn == Conn.error) {
      connect();
    } else {
      open?.resume();
    }
  }

  @override
  void dispose() {
    _disposed = true;
    open?.close();
    open = null;
    _client?.close();
    super.dispose();
  }
}

enum Live { loading, live, reconnecting, paused, failed }

enum ItemKind { user, assistant, tool, status, approval, error, result, note }

/// One row of the transcript, built from events.
class TranscriptItem {
  TranscriptItem(this.kind, this.text, {this.jobId, this.title, this.status, this.detail, this.approvalId, this.seq = 0, this.fromDeltas = false, this.files = const [], this.steered = false});
  final ItemKind kind;
  String text;
  final String? jobId;
  final String? title;
  final String? status;
  final String? detail;
  final String? approvalId;
  final int seq;
  bool fromDeltas;
  /// Names of files sent with a user message.
  final List<String> files;
  /// A user message sent while the agent was working.
  final bool steered;
}

const _hiddenTypes = {'heartbeat', 'ping', 'terminal'};
bool _secretish(String type) => RegExp(r'thought|thinking|reasoning', caseSensitive: false).hasMatch(type);

String _short(Object? v, [int max = 600]) {
  final s = v is String ? v : const JsonEncoder.withIndent(' ').convert(v);
  return s.length > max ? '${s.substring(0, max)}…' : s;
}

/// Folds events (in seq order) into transcript rows. Assistant deltas of one job join into one bubble; a full
/// assistant message that repeats the streamed text replaces it instead of duplicating it. Unknown types show
/// their readable text; anything that looks like raw model thinking is never shown.
List<TranscriptItem> buildTranscript(Iterable<CodingEvent> events) {
  final out = <TranscriptItem>[];
  final tools = <(String?,String),int>{};
  for (final e in events) {
    if (_hiddenTypes.contains(e.type) || _secretish(e.type)) continue;
    final jobId = e.jobId ?? e.field('jobId');
    switch (e.type) {
      case 'user':
        final t = e.field('text') ?? '';
        final files = [
          for (final f in (e.map['attachments'] is List ? e.map['attachments'] as List : const []))
            if (f is Map && f['name'] is String) f['name'] as String,
        ];
        if (t.isNotEmpty || files.isNotEmpty) out.add(TranscriptItem(ItemKind.user, t, jobId: jobId, seq: e.seq, files: files, steered: e.map['steer'] != null));
      case 'assistant':
        final t = e.field('text') ?? '';
        if (t.isEmpty) continue;
        final last = out.lastOrNull;
        final sameBubble = last != null && last.kind == ItemKind.assistant && last.jobId == jobId;
        if (e.map['delta'] == true) {
          if (sameBubble && last.fromDeltas) {
            last.text += t;
          } else {
            out.add(TranscriptItem(ItemKind.assistant, t, jobId: jobId, seq: e.seq, fromDeltas: true));
          }
        } else if (sameBubble && last.fromDeltas && (t == last.text || t.startsWith(last.text))) {
          last
            ..text = t
            ..fromDeltas = false;
        } else {
          out.add(TranscriptItem(ItemKind.assistant, t, jobId: jobId, seq: e.seq));
        }
      case 'usage':
        continue;
      case 'tool':
        final key = (jobId,e.field('id') ?? 'seq:${e.seq}');
        final index = tools[key];
        final old = index==null?null:out[index];
        final item = TranscriptItem(ItemKind.tool,e.field('title') ?? old?.text ?? 'Tool',
          jobId:jobId,title:e.field('title') ?? old?.title,status:e.field('status') ?? old?.status,
          detail:e.field('detail') ?? old?.detail,seq:old?.seq ?? e.seq);
        if(index==null){
          tools[key]=out.length;
          out.add(item);
        } else {
          out[index]=item;
        }
      case 'status':
        final s = e.field('status') ?? '';
        if (s.isEmpty) continue;
        final last = out.lastOrNull;
        if (last != null && last.kind == ItemKind.status && last.text == s && last.jobId == jobId) continue;
        out.add(TranscriptItem(ItemKind.status, s, jobId: jobId, status: s, seq: e.seq));
      case 'approval':
        final a = e.map['approval'];
        if (a is! Map) continue;
        final id = a['id']?.toString();
        if (id == null || out.any((x) => x.approvalId == id)) continue;
        out.add(TranscriptItem(ItemKind.approval, a['title']?.toString() ?? 'Approval', jobId: jobId, approvalId: id, seq: e.seq));
      case 'error':
        out.add(TranscriptItem(ItemKind.error, e.field('message') ?? e.field('text') ?? 'Something went wrong.', jobId: jobId, seq: e.seq));
      case 'result':
        final title = e.field('title');
        final summary = e.field('summary') ?? e.field('text');
        final m = Map<String, dynamic>.of(e.map)..remove('jobId');
        out.add(
          TranscriptItem(
            ItemKind.result,
            summary ?? (e.data is String ? e.data as String : (m.isEmpty ? 'Done' : _short(m))),
            jobId: jobId,
            title: title ?? 'Result',
            status: e.field('status'),
            seq: e.seq,
          ),
        );
      default:
        final t = e.field('text') ?? e.field('message') ?? e.field('summary') ?? e.field('title');
        final body = t ?? (e.data is String ? e.data as String : (e.map.isEmpty ? '' : _short(e.map, 300)));
        if (body.isEmpty) continue;
        out.add(TranscriptItem(ItemKind.note, body, jobId: jobId, title: e.type, seq: e.seq));
    }
  }
  return out;
}

/// One open session: history + live events, with reconnect that resumes after the last seen sequence number
/// (so nothing is resent and nothing is shown twice).
class SessionState extends ChangeNotifier {
  SessionState(this._client, this.sessionId, {Session? initial, this.backoff = const [1, 2, 4, 8, 15, 30]}) : session = initial;

  final CodingClient _client;
  Future<Map<String, dynamic>> voice(Map<String, dynamic> body) => _client.voice(sessionId, body);
  final String sessionId;

  /// Reconnect delays in seconds; the last one repeats.
  final List<int> backoff;

  Session? session;
  List<Job> jobs = [];
  final approvals = <String, Approval>{};

  /// Remembered "Always approve" scopes for this session, as the server reports them.
  List<Grant> grants = const [];
  final _deciding = <String>{};
  final _revoking = <String>{};
  bool deciding(String approvalId) => _deciding.contains(approvalId);
  bool revoking(String grantId) => _revoking.contains(grantId);
  final _events = <int, CodingEvent>{};
  int lastSeq = 0;
  Map? get tokenUsage => _events.values.where((e)=>e.type=='usage' && e.map['total'] is Map).lastOrNull?.map['total'] as Map?;
  List<TranscriptItem> items = const [];

  Live live = Live.loading;
  String? error;
  int reconnects = 0;
  bool sending = false;

  String terminalOutput = '';
  int _terminalSeq = 0; // terminal events up to this seq are already in terminalOutput
  TerminalInfo? terminal;
  DiffInfo? diff;
  String? diffError;
  String? terminalError;

  StreamSubscription<CodingEvent>? _sub;
  Timer? _retry;
  int _failures = 0;
  bool _disposed = false;
  bool _paused = false;

  Job? get activeJob => jobs.where((j) => j.active).lastOrNull;
  List<Approval> get pending => approvals.values.where((a) => a.pending).toList();

  void _notify() {
    if (!_disposed) notifyListeners();
  }

  Future<void> start() => _sync();

  /// Loads the session detail (history, jobs, approvals), merges it, then opens the event stream.
  Future<void> _sync() async {
    if (_disposed || _paused) return;
    _sub?.cancel();
    _sub = null;
    try {
      final d = await _client.session(sessionId);
      if (_disposed || _paused) return;
      session = d.session;
      jobs = d.jobs;
      for (final a in d.approvals) {
        approvals[a.id] = a;
      }
      grants = d.grants;
      for (final e in d.events) {
        _addEvent(e, rebuild: false);
      }
      _rebuild();
      _listen();
    } on CodingException catch (e) {
      _dropped(e);
    }
  }

  void _listen() {
    if (_disposed || _paused) return;
    _sub = _client
        .events(sessionId, after: lastSeq)
        .listen(
          (e) {
            if (_failures > 0 || live != Live.live) {
              _failures = 0;
              live = Live.live;
              error = null;
            }
            _addEvent(e);
          },
          onError: (Object e) => _dropped(e is CodingException ? e : CodingException(0, '$e')),
          cancelOnError: true,
        );
    live = Live.live;
    error = null;
    _notify();
  }

  void _dropped(CodingException e) {
    if (_disposed || _paused) return;
    _sub?.cancel();
    _sub = null;
    if (e.status == 404) {
      live = Live.failed;
      error = 'This session no longer exists.';
      _notify();
      return;
    }
    final wait = backoff[_failures.clamp(0, backoff.length - 1)];
    _failures++;
    reconnects++;
    live = Live.reconnecting;
    error = e.message;
    _retry?.cancel();
    _retry = Timer(Duration(seconds: wait), _sync);
    _notify();
  }

  /// Tries again now instead of waiting for the backoff.
  void reconnect() {
    _retry?.cancel();
    _paused = false;
    live = Live.loading;
    _notify();
    _sync();
  }

  void pause() {
    _paused = true;
    _retry?.cancel();
    _sub?.cancel();
    _sub = null;
    live = Live.paused;
    _notify();
  }

  void resume() {
    if (!_paused && live == Live.live) return;
    reconnect();
  }

  void _addEvent(CodingEvent e, {bool rebuild = true}) {
    if (e.seq > 0 && _events.containsKey(e.seq)) return;
    if (e.seq > 0) {
      _events[e.seq] = e;
      if (e.seq > lastSeq) lastSeq = e.seq;
    }
    switch (e.type) {
      case 'status':
        final s = e.field('status');
        final jobId = e.field('jobId') ?? e.jobId;
        if (s != null && jobId != null) {
          jobs = [for (final j in jobs) j.id == jobId ? j.withStatus(s) : j];
        }
      case 'approval':
        final a = e.map['approval'];
        if (a is Map) {
          final ap = Approval.fromJson(a.cast<String, dynamic>());
          approvals[ap.id] = ap;
        }
      case 'terminal':
        if (e.seq == 0 || e.seq > _terminalSeq) terminalOutput += e.field('text') ?? '';
      case 'mode':
        final m = e.field('mode');
        final cur = session;
        if (m != null && cur != null && e.field('session_id') == cur.id && cur.mode != m) session = cur.withMode(m);
      case 'grants':
        final g = e.map['grants'];
        if (g is List) grants = [for (final x in g.whereType<Map>()) Grant.fromJson(x.cast<String, dynamic>())];
    }
    if (rebuild) _rebuild();
  }

  void _rebuild() {
    final sorted = _events.keys.toList()..sort();
    items = buildTranscript(sorted.map((k) => _events[k]!));
    _notify();
  }

  /// Sends a prompt (and files). While the agent is working, the message steers it instead of queueing:
  /// `onInfo` gets a short note saying how. Returns an error message, or null.
  Future<String?> send(String prompt, {bool needsEmulator = false, List<OutgoingFile> files = const [], void Function(String)? onInfo}) async {
    final p = prompt.trim();
    if ((p.isEmpty && files.isEmpty) || sending) return null;
    sending = true;
    _notify();
    try {
      final r = await _client.postMessage(sessionId, p, needsEmulator: needsEmulator, files: files, steer: activeJob != null);
      final j = r.job;
      if (r.steered == 'added') onInfo?.call('Added to what the agent is doing now.');
      if (r.steered == 'interrupted') onInfo?.call('Stopped the current step; your message runs next in the same conversation.');
      jobs = [...jobs.where((x) => x.id != j.id), j];
      if (live != Live.live && !_paused) reconnect();
      return null;
    } on CodingException catch (e) {
      return e.offline ? 'Not sent: can\'t reach the server.' : 'Not sent: ${e.message}';
    } finally {
      sending = false;
      _notify();
    }
  }

  Future<String?> cancel() async {
    final j = activeJob;
    if (j == null) return null;
    try {
      await _client.cancelJob(j.id);
      return null;
    } on CodingException catch (e) {
      return 'Couldn\'t cancel: ${e.message}';
    }
  }

  /// Sends one decision. A second tap on the same card while the first is in flight is ignored.
  Future<String?> decide(Approval a, ApprovalDecision d) async {
    if (_deciding.contains(a.id)) return null;
    if (d == ApprovalDecision.always && !a.rememberable) return 'This action can only be approved once.';
    _deciding.add(a.id);
    _notify();
    try {
      await _client.decide(a.id, d, sessionId: sessionId);
      approvals[a.id] = a.withStatus(
        d == ApprovalDecision.deny ? 'denied' : 'approved',
        decision: switch (d) {
          ApprovalDecision.once => 'once',
          ApprovalDecision.always => 'always',
          ApprovalDecision.deny => 'deny',
        },
      );
      if (d == ApprovalDecision.always) await loadGrants();
      return null;
    } on CodingException catch (e) {
      // It may have expired or been answered elsewhere: refresh so the card shows the real state.
      try {
        for (final x in await _client.approvals(sessionId)) {
          approvals[x.id] = x;
        }
      } catch (_) {}
      return 'Couldn\'t ${d == ApprovalDecision.deny ? 'deny' : 'approve'}: ${e.message}';
    } finally {
      _deciding.remove(a.id);
      _notify();
    }
  }

  Future<void> loadGrants() async {
    try {
      grants = await _client.grants(sessionId);
    } on CodingException catch (_) {}
    _notify();
  }

  bool changingMode = false;

  /// Set by the screen that opened this session, so the session list shows the new mode.
  void Function(Session)? onModeChanged;

  /// Switches this session's permission mode. Returns an error message, or null.
  Future<String?> setMode(PermissionMode m) async {
    final cur = session;
    if (changingMode || cur == null || cur.mode == m.wire) return null;
    changingMode = true;
    _notify();
    try {
      final s = await _client.setMode(sessionId, m.wire);
      session = s;
      onModeChanged?.call(s);
      return null;
    } on CodingException catch (e) {
      return 'Couldn\'t change the mode: ${e.message}';
    } finally {
      changingMode = false;
      _notify();
    }
  }

  /// Revokes one remembered approval; the next matching action asks again.
  Future<String?> revoke(Grant g) async {
    if (_revoking.contains(g.id)) return null;
    _revoking.add(g.id);
    _notify();
    try {
      await _client.revokeGrant(g.id, sessionId);
      grants = [
        for (final x in grants)
          if (x.id != g.id) x,
      ];
      return null;
    } on CodingException catch (e) {
      await loadGrants();
      return 'Couldn\'t revoke: ${e.message}';
    } finally {
      _revoking.remove(g.id);
      _notify();
    }
  }

  Future<void> loadDiff() async {
    try {
      diff = await _client.diff(sessionId);
      diffError = null;
    } on CodingException catch (e) {
      diffError = e.message;
    }
    _notify();
  }

  Future<void> loadTerminal() async {
    final at = lastSeq;
    try {
      final t = await _client.terminal(sessionId);
      terminal = t;
      terminalOutput = t.output;
      _terminalSeq = at;
      // Terminal events that arrived while the request was in flight.
      for (final e in _events.values.where((e) => e.type == 'terminal' && e.seq > at)) {
        terminalOutput += e.field('text') ?? '';
      }
      terminalError = null;
    } on CodingException catch (e) {
      terminalError = e.message;
    }
    _notify();
  }

  /// Requests a command; returns an error message or null. The approval card appears for an explicit decision.
  Future<String?> requestCommand(String command) async {
    final c = command.trim();
    if (c.isEmpty) return null;
    try {
      final a = await _client.requestCommand(sessionId, c);
      if (a.id.isNotEmpty) approvals[a.id] = a;
      _notify();
      return null;
    } on CodingException catch (e) {
      return 'Couldn\'t request it: ${e.message}';
    }
  }

  /// Stops the stream and timers. Widgets still listening (e.g. a route animating out) stay safe because
  /// this doesn't dispose the notifier; it just never notifies again.
  void close() {
    _disposed = true;
    _retry?.cancel();
    _retry = null;
    _sub?.cancel();
    _sub = null;
  }

  bool get closed => _disposed;
}
