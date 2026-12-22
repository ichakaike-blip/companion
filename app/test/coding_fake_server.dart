import 'dart:async';
import 'dart:convert';

import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

/// In-process stand-in for the Coding API, used only by tests. Speaks the contract shapes, records requests
/// and lets a test push SSE events or drop the stream.
class FakeCodingServer {
  FakeCodingServer({this.offline = false, this.bootstrapStatus = 200});

  bool offline;
  int bootstrapStatus;
  final requests = <http.BaseRequest>[];
  final bodies = <String, List<Map<String, dynamic>>>{};
  int bootstraps = 0;
  final teamMessages = <Map<String, dynamic>>[];
  String cookie = 'cs=abc123';
  String csrf = 'csrf-1';

  /// When set, the next request to this path answers 401 once (session expired).
  String? expireOnce;

  final agents = [
    {
      'id': 'kiro',
      'name': 'Kiro',
      'available': true,
      'defaultModel': 'claude-sonnet-4.5',
      'models': [
        {'id': 'claude-sonnet-4.5', 'name': 'Claude Sonnet 4.5'},
        {'id': 'claude-opus-5.5', 'name': 'Claude Opus 5.5'},
      ],
    },
    {
      'id': 'codex',
      'name': 'Codex',
      'available': true,
      'defaultModel': 'gpt-5',
      'models': [
        {'id': 'gpt-5', 'name': 'GPT-5'},
      ],
    },
    {'id': 'antigravity', 'name': 'Antigravity', 'available': false, 'defaultModel': '', 'models': [], 'reason': 'not installed'},
  ];
  final projects = [
    {'id': 'companion', 'name': 'companion', 'branch': 'feat/vm-coding', 'dirty': true, 'external': false},
  ];
  final sessions = <Map<String, dynamic>>[
    {
      'id': 's1',
      'project': 'companion',
      'agent': 'kiro',
      'model': 'claude-opus-5.5',
      'title': 'Fix login',
      'mode': 'ask',
      'status': 'idle',
      'created_at': '2026-11-21T10:00:00Z',
      'updated_at': '2026-11-21T10:05:00Z',
    },
  ];
  final events = <Map<String, dynamic>>[];
  final approvals = <Map<String, dynamic>>[];
  final jobs = <Map<String, dynamic>>[];
  final grants = <Map<String, dynamic>>[];
  /// `prefs.mode` in bootstrap (the mode last picked on the server).
  String? lastMode;
  /// Answer for `steered` when a message is sent with steer: true.
  String? steerAnswer;
  List<Map<String, dynamic>> usage = [
    {
      'agent': 'kiro',
      'ok': true,
      'plan': 'KIRO POWER',
      'meters': [
        {'label': 'Credits this month', 'usedPercent': 37.7, 'detail': '3,774.4 of 10,000 credits', 'resetsAt': '2026-12-01T00:00:00Z'},
      ],
      'note': 'Overages: disabled',
    },
    {
      'agent': 'codex',
      'ok': true,
      'plan': 'plus',
      'meters': [
        {'label': 'Weekly window (7-day)', 'usedPercent': 100, 'resetsAt': '2026-11-24T10:00:00Z'},
      ],
      'note': "You're out of Codex messages",
    },
    {'agent': 'antigravity', 'ok': false, 'meters': [], 'error': 'agy not signed in'},
    {
      'agent': 'cursor',
      'ok': true,
      'plan': 'Plus',
      'meters': [
        {'label': 'Included usage', 'usedPercent': 14.2, 'detail': "You've used 14% of your included usage", 'resetsAt': '2026-12-26T00:00:00Z'},
      ],
    },
  ];

  /// When set, approval decisions wait for this before answering (to test double taps).
  Completer<void>? holdDecisions;

  /// Open SSE streams, newest last; `after` values they were opened with.
  final streams = <StreamController<List<int>>>[];
  final streamAfter = <int>[];

  void push(Map<String, dynamic> event) {
    events.add(event);
    final s = streams.lastOrNull;
    if (s != null && !s.isClosed) s.add(utf8.encode('event: message\nid: ${event['seq']}\ndata: ${jsonEncode(event)}\n\n'));
  }

  /// Ends the newest live stream with an error, as a dropped connection does.
  void drop() {
    final s = streams.lastOrNull;
    if (s != null && !s.isClosed) {
      s.addError(http.ClientException('Connection reset'));
      s.close();
    }
  }

  List<String> get paths => [for (final r in requests) '${r.method} ${r.url.path}'];

  http.Response _json(Object body, [int status = 200, Map<String, String> headers = const {}]) =>
      http.Response(jsonEncode(body), status, headers: {'content-type': 'application/json', ...headers});

  late final http.Client client = MockClient.streaming((req, bodyStream) async {
    requests.add(req);
    final bodyText = await bodyStream.bytesToString();
    if (offline) throw http.ClientException('Failed host lookup');
    final path = req.url.path;
    if (bodyText.isNotEmpty) (bodies[path] ??= []).add((jsonDecode(bodyText) as Map).cast<String, dynamic>());

    if (path.endsWith('/events')) {
      final c = StreamController<List<int>>();
      streams.add(c);
      final after = int.parse(req.url.queryParameters['after'] ?? '0');
      streamAfter.add(after);
      // Replay what the client missed, as the real server does.
      for (final e in events.where((e) => (e['seq'] as int) > after)) {
        c.add(utf8.encode('id: ${e['seq']}\ndata: ${jsonEncode(e)}\n\n'));
      }
      return http.StreamedResponse(c.stream, 200, headers: {'content-type': 'text/event-stream'});
    }
    if (holdDecisions != null && path.startsWith('/api/approvals/')) await holdDecisions!.future;
    final r = _route(req, path, bodyText);
    return http.StreamedResponse(Stream.value(r.bodyBytes), r.statusCode, headers: r.headers);
  });

  http.Response _route(http.BaseRequest req, String path, String body) {
    if (path == '/health') return _json({'ok': true});
    if (path == '/api/bootstrap') {
      bootstraps++;
      if (bootstrapStatus != 200) return _json({'error': 'not the owner'}, bootstrapStatus);
      return _json(
        {
          'user': {'login': 'owner@example.com', 'name': 'Owner'},
          'csrf': csrf,
          'projects': projects,
          'agents': agents,
          'sessions': sessions,
          if (lastMode != null) 'prefs': {'mode': lastMode},
        },
        200,
        {'set-cookie': '$cookie; Path=/; HttpOnly; Secure; SameSite=Strict; Expires=Wed, 21 Oct 2026 07:28:00 GMT'},
      );
    }
    if (expireOnce == path) {
      expireOnce = null;
      return _json({'error': 'session expired'}, 401);
    }
    if (req.headers['cookie'] != cookie) return _json({'error': 'no session'}, 401);
    if (req.method == 'POST' && req.headers['x-csrf-token'] != csrf) return _json({'error': 'bad csrf'}, 403);

    if (path == '/api/sessions' && req.method == 'GET') return _json({'sessions': sessions});
    if (path == '/api/projects' && req.method == 'POST') {
      final b = jsonDecode(body) as Map;
      final name = b['name'] as String? ?? '';
      if (projects.any((p) => p['id'] == name)) return _json({'error': 'a folder named "$name" already exists'}, 409);
      final p = {'id': name, 'name': name, 'branch': 'main', 'dirty': false, 'external': false};
      projects.add(p);
      return _json({'project': p, 'github': b['github'] == true ? {'url': 'https://github.com/ichakaike-blip/$name'} : null}, 201);
    }
    if (path == '/api/projects') return _json({'projects': projects});
    if (path == '/api/teams/usage') {
      final metric={'usd':0.7945539,'samples':28,'input':1964379,'output':3532,'unpriced':0};
      return _json({'usage':[{'agent':'antigravity','account':'team@example.com','ok':true,'plan':'Antigravity','meters':[{'label':'Gemini models, weekly','usedPercent':100.0}]},{'agent':'kiro','ok':true,'plan':'KIRO POWER','meters':[{'label':'Credits this month','usedPercent':39.2,'detail':'3919.59 of 10000 credits'}]},{'agent':'cursor','ok':true,'plan':'Plus','meters':[{'label':'Included usage','usedPercent':14.2}]}], 'gpt':{'month':metric,'today':metric,'conversation':metric,'note':'Estimate, not the AWS invoice','unreportedJobs':0}});
    }
    if (path == '/api/teams/config') return _json({'agents': agents, 'profiles': {'bedrockRegion': 'us-west-2'}});
    if (path == '/api/teams' && req.method == 'GET') return _json({'runs': const []});
    if (path == '/api/teams' && req.method == 'POST') return _json({'run': {'id': 'team1'}}, 201);
    if (path == '/api/teams/team1/chat') return _json({'messages': teamMessages});
    if (path == '/api/teams/team1/messages') return _json({'run': {'id':'team1'}},202);
    if (path == '/api/teams/team1') return _json({'run': {'id':'team1','title':'Parser','status':'working','pass':1,'max_passes':2,'detail':'AGY working'}, 'members': const []});
    if (path == '/api/teams/team1/cancel' || path == '/api/teams/team1/resume') return _json({'run': {'id':'team1'}});
    if (path == '/api/teams/draft/voice' || path == '/api/teams/team1/voice') {
      final action = (jsonDecode(body) as Map)['action'];
      if (action == 'start') return _json({'id': 'voice-test'});
      if (action == 'audio') return _json({'text': 'Fix parser'});
      if (action == 'finish') return _json({'transcript': 'Fix parser', 'prompt': 'Fix parser'});
      return _json({});
    }
    if (path == '/api/usage') return _json({'usage': usage, 'gpt': {'month': {'usd': 0.7946, 'samples': 28, 'input': 1964379, 'output': 3532, 'unpriced': 0}, 'today': {'usd': 0.01, 'samples': 1, 'input': 10, 'output': 2, 'unpriced': 0}, 'conversation': req.url.queryParameters['session'] == null ? null : {'usd': 0.1250, 'samples': 2, 'input': 100, 'output': 20, 'unpriced': 0}, 'models': [{'model': 'global.openai.gpt-6.2-sol', 'usd': 0.7946}], 'unreportedJobs': 0, 'note': 'Estimate, not the AWS invoice'}});
    if (path == '/api/agents') return _json({'agents': agents});
    if (path == '/api/results') {
      return _json({
        'results': [
          {
            'id': 'r1',
            'title': 'Tests',
            'status': 'completed',
            'summary': '12 passed',
            'artifacts': [
              {'id': 'a1', 'label': 'report.txt', 'mime': 'text/plain', 'url': '/api/artifacts/a1'},
            ],
          },
        ],
      });
    }
    if (path == '/api/sessions' && req.method == 'POST') {
      final b = jsonDecode(body) as Map<String, dynamic>;
      final s = {
        'id': 's${sessions.length + 1}',
        'project': b['project'],
        'agent': b['agent'],
        'model': b['model'],
        'title': b['title'] ?? 'New session',
        'mode': b['mode'] ?? 'ask',
        'status': 'idle',
        'created_at': '2026-11-21T12:00:00Z',
        'updated_at': '2026-11-21T12:00:00Z',
      };
      sessions.insert(0, s);
      return _json({'session': s});
    }
    final m = RegExp(r'^/api/sessions/([^/]+)(/.*)?$').firstMatch(path);
    if (m != null) {
      final id = m[1]!;
      final rest = m[2] ?? '';
      final s = sessions.where((x) => x['id'] == id).firstOrNull;
      if (s == null) return _json({'error': 'not found'}, 404);
      switch (rest) {
        case '':
          return _json({'session': s, 'jobs': jobs, 'events': events, 'approvals': approvals, 'grants': grants});
        case '/mode':
          final mode = (jsonDecode(body) as Map)['mode'];
          if (!const ['ask', 'edits', 'auto'].contains(mode)) return _json({'error': 'mode must be ask, edits or auto'}, 400);
          s['mode'] = mode;
          return _json({'session': s});
        case '/grants':
          return _json({'grants': grants, 'audit': []});
        case '/messages':
          final b = jsonDecode(body) as Map;
          if (b['steer'] == true && steerAnswer != null) {
            final running = jobs.lastWhere((x) => x['status'] == 'running', orElse: () => jobs.last);
            return _json({'job': running, 'steered': steerAnswer});
          }
          final j = {'id': 'j${jobs.length + 1}', 'session_id': id, 'prompt': b['prompt'], 'status': 'queued'};
          jobs.add(j);
          return _json({'job': j});
        case '/approvals':
          return _json({'approvals': approvals});
        case '/diff':
          return _json({
            'branch': 'feat/vm-coding',
            'files': [
              {'path': 'app/lib/a.dart', 'status': 'M'},
            ],
            'diff': '--- a\n+++ b\n@@ -1 +1 @@\n-old\n+new',
          });
        case '/terminal':
          if (req.method == 'GET') return _json({'output': '\$ ls\nREADME.md\n', 'available': true});
          final a = {
            'id': 'ap${approvals.length + 1}',
            'session_id': id,
            'job_id': null,
            'kind': 'command',
            'title': 'Run command',
            'detail': (jsonDecode(body) as Map)['command'],
            'risk': 'medium',
            'status': 'pending',
            'scope': {'rememberable': true, 'label': 'Terminal command exactly `${(jsonDecode(body) as Map)['command']}` in the session folder', 'reason': ''},
          };
          approvals.add(a);
          return _json({'approval': a});
      }
    }
    final job = RegExp(r'^/api/jobs/([^/]+)/cancel$').firstMatch(path);
    if (job != null) return _json({'ok': true});
    final ap = RegExp(r'^/api/approvals/([^/]+)$').firstMatch(path);
    if (ap != null) {
      final a = approvals.where((x) => x['id'] == ap[1]).firstOrNull;
      if (a == null) return _json({'error': 'not found'}, 404);
      if (a['status'] != 'pending') return _json({'error': 'approval already ${a['status']}'}, 409);
      final d = (jsonDecode(body) as Map)['decision'];
      final scope = a['scope'] is Map ? a['scope'] as Map : const {};
      if (d == 'always' && scope['rememberable'] != true) return _json({'error': 'this action can only be approved once'}, 409);
      a['status'] = d == 'deny' ? 'denied' : 'approved';
      a['decision'] = d == 'always'
          ? 'always'
          : d == 'deny'
          ? 'deny'
          : 'once';
      if (d == 'always') grants.add({'id': 'g${grants.length + 1}', 'session_id': a['session_id'], 'kind': 'terminal', 'label': scope['label'], 'uses': 0});
      return _json({'ok': true});
    }
    final gr = RegExp(r'^/api/grants/([^/]+)/revoke$').firstMatch(path);
    if (gr != null) {
      final before = grants.length;
      grants.removeWhere((g) => g['id'] == gr[1]);
      return before == grants.length ? _json({'error': 'grant already revoked'}, 409) : _json({'ok': true});
    }
    if (path == '/api/artifacts/a1') return http.Response('all good', 200, headers: {'content-type': 'text/plain'});
    return _json({'error': 'no route $path'}, 404);
  }
}
