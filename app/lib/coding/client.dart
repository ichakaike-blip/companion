import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:http/http.dart' as http;

import 'models.dart';
import 'sse.dart';

/// A failed Coding API call. [status] 0 means the server couldn't be reached (offline, Tailscale off, DNS, timeout).
class CodingException implements Exception {
  const CodingException(this.status, this.message);
  final int status;
  final String message;
  bool get offline => status == 0;
  bool get unauthorized => status == 401 || status == 403;
  @override
  String toString() => status == 0 ? message : 'HTTP $status: $message';
}

/// Talks to the Coding service behind Tailscale Serve. Owner identity comes from Tailscale (the phone must be
/// on the tailnet, signed in as the owner); this client never sends the Firebase token.
///
/// `GET /api/bootstrap` sets a session cookie and returns a CSRF token. Both live only in this object's memory:
/// nothing here touches SharedPreferences, so they are gone when the app process ends.
class CodingClient {
  CodingClient(this.base, {http.Client? client, this.idleTimeout = const Duration(seconds: 75)}) : _http = client ?? http.Client();

  /// `https://host[:port]` with no path.
  final Uri base;
  final http.Client _http;

  /// The SSE connection is treated as dead if no bytes (events or heartbeats) arrive for this long.
  final Duration idleTimeout;

  final _cookies = <String, String>{};
  String? _csrf;
  Future<Bootstrap>? _bootstrapping;
  bool _closed = false;

  bool get hasSession => _csrf != null;

  Map<String, String> _headers({bool json = false, bool mutating = false}) => {
    'accept': 'application/json',
    if (json) 'content-type': 'application/json',
    if (_cookies.isNotEmpty) 'cookie': _cookies.entries.map((e) => '${e.key}=${e.value}').join('; '),
    if (mutating && _csrf != null) 'x-csrf-token': _csrf!,
    // Native apps send no Origin; send ours so a same-origin check on the server passes for the right host only.
    if (mutating) 'origin': base.origin,
  };

  Uri _uri(String path, [Map<String, String>? query]) => base.replace(path: path, queryParameters: query == null || query.isEmpty ? null : query);

  /// Keeps the session cookie from a response. `Set-Cookie` headers arrive comma-joined; dates in `Expires`
  /// also contain commas, so split only where a new `name=` starts.
  void _takeCookies(http.BaseResponse r) {
    final raw = r.headers['set-cookie'];
    if (raw == null || raw.isEmpty) return;
    for (final c in raw.split(RegExp(r',(?=\s*[!#$%&*+\-.^_`|~0-9A-Za-z]+=)'))) {
      final first = c.split(';').first.trim();
      final eq = first.indexOf('=');
      if (eq <= 0) continue;
      final name = first.substring(0, eq).trim();
      final value = first.substring(eq + 1).trim();
      final attrs = c.toLowerCase();
      if (value.isEmpty || attrs.contains('max-age=0')) {
        _cookies.remove(name);
      } else {
        _cookies[name] = value;
      }
    }
  }

  dynamic _decode(http.Response r) {
    _takeCookies(r);
    Object? body;
    try {
      body = r.body.isEmpty ? null : jsonDecode(r.body);
    } catch (_) {
      body = null;
    }
    if (r.statusCode >= 400) {
      final msg = body is Map && body['error'] != null ? body['error'].toString() : (r.reasonPhrase ?? 'Request failed');
      throw CodingException(r.statusCode, msg);
    }
    if (body == null && r.body.isNotEmpty) throw CodingException(r.statusCode, 'The server sent something that isn\'t JSON.');
    return body;
  }

  Future<http.Response> _guard(Future<http.Response> f, Duration timeout) async {
    if (_closed) throw const CodingException(0, 'Connection closed.');
    try {
      return await f.timeout(timeout);
    } on TimeoutException {
      throw const CodingException(0, 'The server took too long to answer.');
    } on http.ClientException catch (e) {
      throw CodingException(0, 'Can\'t reach the server (${e.message}).');
    } on CodingException {
      rethrow;
    } catch (e) {
      // SocketException, HandshakeException etc. (dart:io types aren't imported so this stays web-safe).
      throw CodingException(0, 'Can\'t reach the server. ${e.runtimeType}');
    }
  }

  /// `GET /health`. True only for `{ok:true}`.
  Future<bool> health() async {
    final r = await _guard(_http.get(_uri('/health'), headers: const {'accept': 'application/json'}), const Duration(seconds: 10));
    final body = _decode(r);
    return body is Map && body['ok'] == true;
  }

  /// Starts (or refreshes) the cookie session. Concurrent callers share one request.
  Future<Bootstrap> bootstrap() => _bootstrapping ??= _bootstrap().whenComplete(() => _bootstrapping = null);

  Future<Bootstrap> _bootstrap() async {
    final r = await _guard(_http.get(_uri('/api/bootstrap'), headers: _headers()), const Duration(seconds: 20));
    final body = _decode(r);
    if (body is! Map) throw const CodingException(500, 'Bootstrap answer is missing.');
    final b = Bootstrap.fromJson(body.cast<String, dynamic>());
    _csrf = b.csrf.isEmpty ? null : b.csrf;
    return b;
  }

  /// One request; if the session expired (401/403), bootstraps once and retries. A 401/403 means the server
  /// refused before acting, so the retry can't double-submit a prompt.
  Future<dynamic> _call(String method, String path, {Object? body, Map<String, String>? query, Duration? timeout}) async {
    Future<http.Response> send() {
      final mutating = method != 'GET';
      final h = _headers(json: body != null, mutating: mutating);
      final u = _uri(path, query);
      return _guard(switch (method) {
        'GET' => _http.get(u, headers: h),
        _ => _http.post(u, headers: h, body: jsonEncode(body ?? const {})),
      }, timeout ?? (method == 'GET' ? const Duration(seconds: 20) : const Duration(seconds: 30)));
    }

    if (!hasSession) await bootstrap();
    try {
      return _decode(await send());
    } on CodingException catch (e) {
      if (!e.unauthorized) rethrow;
      await bootstrap();
      return _decode(await send());
    }
  }

  Map<String, dynamic> _map(Object? v) => v is Map ? v.cast<String, dynamic>() : const {};
  List<Map<String, dynamic>> _items(Object? v, String key) {
    final l = _map(v)[key];
    return l is List ? l.whereType<Map>().map((e) => e.cast<String, dynamic>()).toList() : const [];
  }

  Future<Map<String, dynamic>> voice(String id, Map<String, dynamic> body) async =>
      _map(await _call("POST", "/api/sessions/${Uri.encodeComponent(id)}/voice", body: body, timeout: const Duration(seconds: 35)));

  Future<Map<String, dynamic>> teamVoice(String? id, Map<String, dynamic> body) async =>
      _map(await _call("POST", "/api/teams/${Uri.encodeComponent(id ?? 'draft')}/voice", body: body, timeout: const Duration(seconds: 35)));

  Future<Map<String, dynamic>> teamConfig() async => _map(await _call('GET', '/api/teams/config', timeout: const Duration(seconds: 60)));
  Future<List<Map<String, dynamic>>> teamRuns() async => _items(await _call('GET', '/api/teams'), 'runs');
  Future<Map<String, dynamic>> teamRun(String id) async => _map(await _call('GET', '/api/teams/${Uri.encodeComponent(id)}'));
  Future<Map<String, dynamic>> createTeam(Map<String, dynamic> input) async =>
      _map(_map(await _call('POST', '/api/teams', body: input, timeout: const Duration(seconds: 90)))['run']);
  Future<Map<String,dynamic>> teamUsage({bool fresh=false,String? teamId}) async => _map(await _call('GET','/api/teams/usage',query:{if(fresh)'fresh':'1','team':?teamId},timeout:const Duration(seconds:60)));
  Future<Map<String, dynamic>> teamChat(String id) async => _map(await _call('GET', '/api/teams/${Uri.encodeComponent(id)}/chat'));
  Future<void> messageTeam(String id, String prompt, {List<OutgoingFile> files = const []}) async {
    await _call('POST', '/api/teams/${Uri.encodeComponent(id)}/messages', body:{'prompt':prompt,if(files.isNotEmpty)'attachments':[for(final f in files)f.toJson()]},timeout:const Duration(minutes:3));
  }
  Future<Uint8List> teamImage(String id, String path) async {
    if (!hasSession) await bootstrap();
    final r = await _guard(_http.get(_uri('/api/teams/${Uri.encodeComponent(id)}/image',{'path':path}),headers:_headers()),const Duration(seconds:30));
    if (r.statusCode>=400) _decode(r);
    return r.bodyBytes;
  }
  Future<void> configureTeam(String id, Map<String,dynamic> changes) async {
    await _call('POST','/api/teams/${Uri.encodeComponent(id)}/settings',body:changes);
  }
  Future<void> handoffTeam(String id, String lead) async {
    await _call('POST','/api/teams/${Uri.encodeComponent(id)}/handoff',body:{'lead':lead});
  }
  Future<void> reviewTeam(String id) async {
    await _call('POST','/api/teams/${Uri.encodeComponent(id)}/review',body:const {});
  }
  Future<void> teamAction(String id, {required bool resume}) async {
    await _call('POST', '/api/teams/${Uri.encodeComponent(id)}/${resume ? 'resume' : 'cancel'}', body: const {});
  }

  Future<List<Project>> projects() async => [for (final p in _items(await _call('GET', '/api/projects'), 'projects')) Project.fromJson(p)];
  /// Creates an empty git project on the VM; with `github`, also a private GitHub repo. Returns the project and,
  /// for GitHub, its URL or the error (the local project exists either way).
  Future<(Project, String?, String?)> createProject(String name, {bool github = false}) async {
    final m = _map(await _call('POST', '/api/projects', body: {'name': name, if (github) 'github': true}, timeout: const Duration(minutes: 2)));
    final g = _map(m['github']);
    return (Project.fromJson(_map(m['project'])), g['url'] as String?, g['error'] as String?);
  }
  Future<List<Agent>> agents() async => [for (final a in _items(await _call('GET', '/api/agents'), 'agents')) Agent.fromJson(a)];
  Future<List<Session>> sessions() async => [for (final s in _items(await _call('GET', '/api/sessions'), 'sessions')) Session.fromJson(s)];

  Future<Session> createSession({required String project, required String agent, required String model, String? title, bool worktree = false, String mode = 'ask'}) async {
    final r = await _call(
      'POST',
      '/api/sessions',
      body: {
        'project': project,
        'agent': agent,
        'model': model,
        if (title != null && title.trim().isNotEmpty) 'title': title.trim(),
        'mode': mode,
        if (worktree) 'worktree': true,
      },
    );
    return Session.fromJson(_map(_map(r)['session']));
  }

  Future<SessionDetail> session(String id) async => SessionDetail.fromJson(_map(await _call('GET', '/api/sessions/${Uri.encodeComponent(id)}')));

  Future<Job> sendMessage(String sessionId, String prompt, {bool needsEmulator = false}) async =>
      (await postMessage(sessionId, prompt, needsEmulator: needsEmulator)).job;

  /// Sends a prompt with optional files. With `steer`, a message sent while the agent works goes into the
  /// running turn (Codex) or replaces it (Kiro, Antigravity) instead of queueing; `steered` says which.
  Future<SentMessage> postMessage(String sessionId, String prompt, {bool needsEmulator = false, List<OutgoingFile> files = const [], bool steer = false}) async {
    final r = await _call(
      'POST',
      '/api/sessions/${Uri.encodeComponent(sessionId)}/messages',
      body: {
        'prompt': prompt,
        if (needsEmulator) 'needsEmulator': true,
        if (steer) 'steer': true,
        if (files.isNotEmpty) 'attachments': [for (final f in files) f.toJson()],
      },
      // Photos and PDFs can take a while over a phone connection.
      timeout: files.isEmpty ? null : const Duration(minutes: 3),
    );
    final m = _map(r);
    return SentMessage(Job.fromJson(_map(m['job'])), m['steered'] is String ? m['steered'] as String : null);
  }

  /// Plan meters plus the same Amazon Bedrock GPT estimate shown in Team.
  /// [sessionId] prices that individual chat alongside the month and today totals.
  Future<({List<AgentUsage> agents, Map<String, dynamic>? gpt})> usage({bool fresh = false, String? sessionId}) async {
    final body = _map(await _call('GET', '/api/usage', query: {if (fresh) 'fresh': '1', 'session': ?sessionId}, timeout: const Duration(seconds: 60)));
    final gpt = body['gpt'];
    return (agents: [for (final u in _items(body, 'usage')) AgentUsage.fromJson(u)], gpt: gpt is Map ? gpt.cast<String, dynamic>() : null);
  }

  Future<void> cancelJob(String jobId) => _call('POST', '/api/jobs/${Uri.encodeComponent(jobId)}/cancel', body: const {});

  Future<List<Approval>> approvals(String sessionId) async => [
    for (final a in _items(await _call('GET', '/api/sessions/${Uri.encodeComponent(sessionId)}/approvals'), 'approvals')) Approval.fromJson(a),
  ];

  /// Decides one approval. [ApprovalDecision.always] asks the server to remember the exact scope shown on the
  /// card for this session; the server refuses it for actions that can only be approved once.
  Future<void> decide(String approvalId, ApprovalDecision decision, {String? sessionId}) => _call(
    'POST',
    '/api/approvals/${Uri.encodeComponent(approvalId)}',
    body: {'decision': decision.wire, if (sessionId != null && sessionId.isNotEmpty) 'session_id': sessionId},
  );

  /// Changes the session's permission mode (ask | edits | auto). Applies from the agent's next action.
  Future<Session> setMode(String sessionId, String mode) async {
    final r = await _call('POST', '/api/sessions/${Uri.encodeComponent(sessionId)}/mode', body: {'mode': mode});
    return Session.fromJson(_map(_map(r)['session']));
  }

  Future<List<Grant>> grants(String sessionId) async => [
    for (final g in _items(await _call('GET', '/api/sessions/${Uri.encodeComponent(sessionId)}/grants'), 'grants')) Grant.fromJson(g),
  ];

  Future<void> revokeGrant(String grantId, String sessionId) =>
      _call('POST', '/api/grants/${Uri.encodeComponent(grantId)}/revoke', body: {'session_id': sessionId});

  Future<DiffInfo> diff(String sessionId) async => DiffInfo.fromJson(_map(await _call('GET', '/api/sessions/${Uri.encodeComponent(sessionId)}/diff')));

  Future<List<ResultItem>> results() async => [for (final r in _items(await _call('GET', '/api/results'), 'results')) ResultItem.fromJson(r)];

  Future<TerminalInfo> terminal(String sessionId) async =>
      TerminalInfo.fromJson(_map(await _call('GET', '/api/sessions/${Uri.encodeComponent(sessionId)}/terminal')));

  /// Asks to run a command. The server answers with a pending approval; nothing runs until it is approved.
  Future<Approval> requestCommand(String sessionId, String command) async {
    final r = await _call('POST', '/api/sessions/${Uri.encodeComponent(sessionId)}/terminal', body: {'command': command});
    return Approval.fromJson(_map(_map(r)['approval']));
  }

  /// Downloads an artifact. Only same-origin URLs are fetched, so the cookie never goes to another host.
  Future<Uint8List> artifact(Artifact a) async {
    final u = a.url.isEmpty ? _uri('/api/artifacts/${Uri.encodeComponent(a.id)}') : base.resolve(a.url);
    if (u.origin != base.origin) throw const CodingException(400, 'Artifact is on another host.');
    if (!hasSession) await bootstrap();
    final r = await _guard(_http.get(u, headers: _headers()), const Duration(seconds: 30));
    _takeCookies(r);
    if (r.statusCode >= 400) throw CodingException(r.statusCode, r.reasonPhrase ?? 'Couldn\'t load the file.');
    return r.bodyBytes;
  }

  /// Live events for a session after sequence [after]. The stream ends with an error when the connection drops,
  /// stalls past [idleTimeout] or the server refuses; cancelling the subscription closes the connection.
  Stream<CodingEvent> events(String sessionId, {int after = 0}) {
    final abort = Completer<void>();
    late final StreamController<CodingEvent> out;
    StreamSubscription<SseMessage?>? sub;
    Timer? idle;

    void stop() {
      idle?.cancel();
      if (!abort.isCompleted) abort.complete();
    }

    void fail(Object e) {
      if (out.isClosed) return;
      out.addError(e is CodingException ? e : CodingException(0, 'Live updates dropped. ${e.runtimeType}'));
      stop();
      sub?.cancel();
      out.close();
    }

    void kick() {
      idle?.cancel();
      idle = Timer(idleTimeout, () => fail(const CodingException(0, 'Live updates stalled.')));
    }

    Future<void> start() async {
      if (!hasSession) await bootstrap();
      final req = http.AbortableRequest('GET', _uri('/api/sessions/${Uri.encodeComponent(sessionId)}/events', {'after': '$after'}), abortTrigger: abort.future)
        ..headers.addAll({..._headers(), 'accept': 'text/event-stream', 'cache-control': 'no-cache', 'last-event-id': '$after'});
      kick();
      final http.StreamedResponse res;
      try {
        res = await _http.send(req).timeout(const Duration(seconds: 20));
      } on TimeoutException {
        throw const CodingException(0, 'The server took too long to answer.');
      } on http.ClientException catch (e) {
        throw CodingException(0, 'Can\'t reach the server (${e.message}).');
      }
      _takeCookies(res);
      if (res.statusCode >= 400) {
        String msg = res.reasonPhrase ?? 'Live updates refused';
        try {
          final b = jsonDecode(await res.stream.bytesToString());
          if (b is Map && b['error'] != null) msg = b['error'].toString();
        } catch (_) {}
        throw CodingException(res.statusCode, msg);
      }
      if (out.isClosed) return;
      sub = parseSse(res.stream).listen(
        (m) {
          kick();
          if (m == null || m.data.isEmpty) return;
          try {
            final j = jsonDecode(m.data);
            if (j is! Map) return;
            final ev = CodingEvent.fromJson(j.cast<String, dynamic>());
            final fixed = ev.seq == 0 && m.id != null
                ? CodingEvent(seq: int.tryParse(m.id!) ?? 0, type: ev.type, data: ev.data, ts: ev.ts, jobId: ev.jobId)
                : ev;
            if (!out.isClosed) out.add(fixed);
          } catch (_) {
            // A malformed line is skipped; the next event still arrives.
          }
        },
        onError: fail,
        onDone: () => fail(const CodingException(0, 'Live updates ended.')),
        cancelOnError: true,
      );
    }

    out = StreamController<CodingEvent>(
      onListen: () => start().catchError(fail),
      // Not awaiting the inner cancel: with cancelOnError the listener's onError waits for this future, and a
      // socket that is already gone may never confirm its cancel, which would hide the drop from the caller.
      onCancel: () {
        stop();
        sub?.cancel();
      },
    );
    return out.stream;
  }

  /// Forgets the in-memory session and closes connections.
  void close() {
    _closed = true;
    _cookies.clear();
    _csrf = null;
    _http.close();
  }
}
