import 'dart:async';
import 'dart:convert';

import 'package:companion/coding/client.dart';
import 'package:companion/coding/models.dart';
import 'package:companion/coding/settings.dart';
import 'package:companion/coding/sse.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'coding_fake_server.dart';

final base = Uri.parse('https://dev-workstation.tail2a63a8.ts.net');

void main() {
  group('SseParser', () {
    test('parses events split across arbitrary chunks, CRLF, comments and multi-line data', () {
      const raw = ': heartbeat\r\nevent: message\r\nid: 7\r\ndata: {"a":\r\ndata: 1}\r\n\r\nid: 8\ndata: x\n\n';
      final p = SseParser();
      final got = <SseMessage>[];
      for (var i = 0; i < raw.length; i += 3) {
        got.addAll(p.add(raw.substring(i, (i + 3).clamp(0, raw.length))));
      }
      expect(got.map((m) => (m.event, m.id, m.data)).toList(), [('message', '7', '{"a":\n1}'), ('message', '8', 'x')]);
    });

    test('keeps a multi-byte character split between byte chunks intact', () async {
      final bytes = utf8.encode('data: café ✓\n\n');
      final msgs = await parseSse(Stream.fromIterable([bytes.sublist(0, 10), bytes.sublist(10)])).where((m) => m != null).toList();
      expect(msgs.single!.data, 'café ✓');
    });
  });

  group('CodingClient', () {
    test('bootstrap keeps the cookie in memory and sends it with CSRF on mutating calls', () async {
      final s = FakeCodingServer();
      final c = CodingClient(base, client: s.client);
      final b = await c.bootstrap();
      expect(b.user.display, 'Owner');
      expect(b.agents.map((a) => a.id), ['antigravity', 'cursor']);
      final job = await c.sendMessage('s1', 'hello');
      expect(job.status, 'queued');
      final post = s.requests.last;
      expect(post.headers['cookie'], 'cs=abc123');
      expect(post.headers['x-csrf-token'], 'csrf-1');
      expect(post.headers['origin'], base.origin);
      expect(post.headers.containsKey('authorization'), isFalse, reason: 'never sends Firebase or other bearer tokens');
      expect(s.bodies['/api/sessions/s1/messages']!.single, {'prompt': 'hello'});
      // GETs carry the cookie but not the CSRF token.
      await c.sessions();
      expect(s.requests.last.headers['x-csrf-token'], isNull);
    });

    test('re-bootstraps once when the session expired, then retries', () async {
      final s = FakeCodingServer();
      final c = CodingClient(base, client: s.client);
      await c.bootstrap();
      s.expireOnce = '/api/sessions';
      final list = await c.sessions();
      expect(list.single.id, 's1');
      expect(s.bootstraps, 2);
    });

    test('unreachable server is an offline error, refused bootstrap is unauthorized', () async {
      final off = CodingClient(base, client: FakeCodingServer(offline: true).client);
      await expectLater(off.bootstrap(), throwsA(isA<CodingException>().having((e) => e.offline, 'offline', true)));
      final refused = CodingClient(base, client: FakeCodingServer(bootstrapStatus: 403).client);
      await expectLater(
        refused.bootstrap(),
        throwsA(isA<CodingException>().having((e) => e.unauthorized, 'unauthorized', true).having((e) => e.message, 'message', 'not the owner')),
      );
    });

    test('createSession posts mode ask and the picked agent/model', () async {
      final s = FakeCodingServer();
      final c = CodingClient(base, client: s.client);
      final x = await c.createSession(project: 'companion', agent: 'antigravity', model: 'gemini-3.8-pro', title: ' T ', worktree: true);
      expect(x.agent, 'antigravity');
      expect(s.bodies['/api/sessions']!.single, {'project': 'companion', 'agent': 'antigravity', 'model': 'gemini-3.8-pro', 'title': 'T', 'mode': 'ask', 'worktree': true});
    });

    test('events stream resumes after the given seq and ends with an error when dropped', () async {
      final s = FakeCodingServer();
      s.events.addAll([
        {'seq': 1, 'type': 'user', 'data': {'text': 'hi'}, 'ts': '2026-11-21T10:00:00Z'},
        {'seq': 2, 'type': 'assistant', 'data': {'text': 'Hel', 'delta': true}, 'ts': '2026-11-21T10:00:01Z'},
      ]);
      final c = CodingClient(base, client: s.client);
      final got = <CodingEvent>[];
      Object? err;
      final done = Completer<void>();
      c.events('s1', after: 1).listen(got.add, onError: (Object e) {
        err = e;
        done.complete();
      });
      await pumpEventQueue();
      expect(s.streamAfter.single, 1);
      expect(s.requests.last.headers['last-event-id'], '1');
      expect(s.requests.last.headers['accept'], 'text/event-stream');
      s.push({'seq': 3, 'type': 'assistant', 'data': {'text': 'lo', 'delta': true}, 'ts': 'x'});
      await pumpEventQueue();
      expect(got.map((e) => e.seq), [2, 3]);
      s.drop();
      await done.future;
      expect(err, isA<CodingException>().having((e) => e.offline, 'offline', true));
    });

    test('artifacts are only fetched from the same origin', () async {
      final s = FakeCodingServer();
      final c = CodingClient(base, client: s.client);
      final bytes = await c.artifact(const Artifact(id: 'a1', label: 'r', mime: 'text/plain', url: '/api/artifacts/a1'));
      expect(utf8.decode(bytes), 'all good');
      await expectLater(c.artifact(const Artifact(id: 'x', label: 'r', mime: 'text/plain', url: 'https://evil.example/x')), throwsA(isA<CodingException>()));
      expect(s.requests.where((r) => r.url.host == 'evil.example'), isEmpty);
    });
  });

  group('CodingSettings', () {
    test('validates the endpoint', () {
      expect(CodingSettings.parseEndpoint('dev-workstation.tail2a63a8.ts.net').uri.toString(), 'https://dev-workstation.tail2a63a8.ts.net');
      expect(CodingSettings.parseEndpoint('https://h.ts.net/').uri.toString(), 'https://h.ts.net');
      expect(CodingSettings.parseEndpoint('http://h.ts.net').error, isNotNull);
      expect(CodingSettings.parseEndpoint('https://u:p@h.ts.net').error, isNotNull);
      expect(CodingSettings.parseEndpoint('https://h.ts.net/api').error, isNotNull);
      expect(CodingSettings.parseEndpoint('http://localhost:8787').uri.toString(), 'http://localhost:8787');
      expect(CodingSettings.parseEndpoint('').error, isNotNull);
      expect(CodingSettings.parseEndpoint('http://100.101.2.3:4517').uri.toString(), 'http://100.101.2.3:4517');
      expect(CodingSettings.parseEndpoint('http://100.200.2.3:4517').error, isNotNull, reason: 'outside 100.64.0.0/10');
      expect(CodingSettings.parseEndpoint('http://192.168.1.5').error, isNotNull);
    });

    test('stores only the endpoint, never cookies or CSRF', () async {
      SharedPreferences.setMockInitialValues({});
      expect((await CodingSettings.load()).toString(), CodingSettings.defaultEndpoint);
      final s = FakeCodingServer();
      final c = CodingClient(base, client: s.client);
      await c.bootstrap();
      await CodingSettings.save(Uri.parse('https://other.tail2a63a8.ts.net'));
      final p = await SharedPreferences.getInstance();
      expect(p.getKeys(), {'coding.endpoint'});
      expect(p.getString('coding.endpoint'), 'https://other.tail2a63a8.ts.net');
      expect((await CodingSettings.load()).host, 'other.tail2a63a8.ts.net');
      await CodingSettings.save(Uri.parse(CodingSettings.defaultEndpoint));
      expect(p.getKeys(), isEmpty);
    });
  });
}
