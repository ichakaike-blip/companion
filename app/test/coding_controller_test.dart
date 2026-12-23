import 'package:companion/coding/client.dart';
import 'package:companion/coding/controller.dart';
import 'package:companion/coding/models.dart';
import 'package:flutter_test/flutter_test.dart';

import 'coding_fake_server.dart';

CodingEvent ev(int seq, String type, Object data, [String? job]) => CodingEvent(seq: seq, type: type, data: data, jobId: job);

CodingController controllerFor(FakeCodingServer s) => CodingController(
  clientFactory: (b) => CodingClient(b, client: s.client),
  loadEndpoint: () async => Uri.parse('https://dev-workstation.tail2a63a8.ts.net'),
  saveEndpoint: (_) async {},
);

void main() {
  group('buildTranscript', () {
    test('folds command updates by job without printing usage JSON', () {
      final items = buildTranscript([
        ev(1,'tool',{'id':'one','title':'Test','status':'running'},'j1'),
        ev(2,'usage',{'threadId':'hidden','total':{'totalTokens':100}},'j1'),
        ev(3,'tool',{'id':'one','status':'completed','detail':'done'},'j1'),
        ev(4,'tool',{'id':'one','title':'Retest','status':'running'},'j2'),
      ]);
      expect(items.map((i)=>i.text),['Test','Retest']);
      expect(items.first.status,'completed');
      expect(items.first.detail,'done');
    });
    test('joins assistant deltas and lets the final message replace them', () {
      final items = buildTranscript([
        ev(1, 'user', {'text': 'fix it'}, 'j1'),
        ev(2, 'assistant', {'text': 'Look', 'delta': true}, 'j1'),
        ev(3, 'assistant', {'text': 'ing…', 'delta': true}, 'j1'),
        ev(4, 'assistant', {'text': 'Looking… done.'}, 'j1'),
        ev(5, 'tool', {'title': 'Read file', 'status': 'completed', 'detail': 'lib/a.dart'}, 'j1'),
        ev(6, 'assistant', {'text': 'Next', 'delta': true}, 'j1'),
      ]);
      expect(items.map((i) => (i.kind, i.text)).toList(), [
        (ItemKind.user, 'fix it'),
        (ItemKind.assistant, 'Looking… done.'),
        (ItemKind.tool, 'Read file'),
        (ItemKind.assistant, 'Next'),
      ]);
      expect(items[2].detail, 'lib/a.dart');
    });

    test('hides thoughts and terminal events, shows unknown types readably, dedupes status', () {
      final items = buildTranscript([
        ev(1, 'agent_thought_chunk', {'text': 'secret plan'}),
        ev(2, 'reasoning', 'more secret'),
        ev(3, 'terminal', {'text': 'ls\n'}),
        ev(4, 'status', {'status': 'running', 'jobId': 'j1'}, 'j1'),
        ev(5, 'status', {'status': 'running', 'jobId': 'j1'}, 'j1'),
        ev(6, 'plan', {'text': 'Step 1'}),
        ev(7, 'error', {'message': 'boom'}),
        ev(8, 'result', {'title': 'Tests', 'summary': '3 passed'}),
      ]);
      expect(items.map((i) => (i.kind, i.text)).toList(), [
        (ItemKind.status, 'running'),
        (ItemKind.note, 'Step 1'),
        (ItemKind.error, 'boom'),
        (ItemKind.result, '3 passed'),
      ]);
      expect(items.any((i) => i.text.contains('secret')), isFalse);
    });
  });

  group('CodingController', () {
    test('defaults to Antigravity with its default model and switches to Cursor', () async {
      final s = FakeCodingServer();
      final c = controllerFor(s);
      await c.start();
      expect(c.conn, Conn.connected);
      expect(c.agentId, 'antigravity');
      expect(c.modelId, 'gemini-3.8-pro');
      expect(c.projectId, 'companion');
      c.pickAgent('cursor');
      expect(c.modelId, 'composer-2.5[fast=false]');
      c.dispose();
    });

    test('reports offline when the endpoint is unreachable, and unauthorized with health ok when refused', () async {
      final off = controllerFor(FakeCodingServer(offline: true));
      await off.start();
      expect(off.conn, Conn.offline);
      expect(off.healthOk, isFalse);
      final refused = controllerFor(FakeCodingServer(bootstrapStatus: 403));
      await refused.start();
      expect(refused.conn, Conn.unauthorized);
      expect(refused.healthOk, isTrue);
      off.dispose();
      refused.dispose();
    });
  });

  group('SessionState', () {
    test('reconnects after a drop, resumes after the last seq, never resends the prompt', () async {
      final s = FakeCodingServer();
      s.events.add({
        'seq': 1,
        'type': 'user',
        'data': {'text': 'hi'},
        'ts': 't',
        'job_id': 'j1',
      });
      final client = CodingClient(Uri.parse('https://h.ts.net'), client: s.client);
      final st = SessionState(client, 's1', backoff: const [0]);
      await st.start();
      await pumpEventQueue();
      expect(st.live, Live.live);
      expect(s.streamAfter, [1]);

      expect(await st.send('do the thing'), isNull);
      s.push({
        'seq': 2,
        'type': 'assistant',
        'data': {'text': 'On it', 'delta': true},
        'ts': 't',
        'job_id': 'j1',
      });
      await pumpEventQueue();
      expect(st.items.last.text, 'On it');

      // Connection drops; an event lands while we're away.
      s.drop();
      s.events.add({
        'seq': 3,
        'type': 'assistant',
        'data': {'text': '!', 'delta': true},
        'ts': 't',
        'job_id': 'j1',
      });
      await pumpEventQueue();
      await Future<void>.delayed(const Duration(milliseconds: 20));
      await pumpEventQueue();

      expect(st.reconnects, 1);
      expect(st.live, Live.live);
      expect(s.streamAfter.last, 3, reason: 'detail fetch caught up to seq 3, stream resumes after it');
      expect(st.items.where((i) => i.kind == ItemKind.assistant).single.text, 'On it!', reason: 'no duplicates after resync');
      expect(s.paths.where((p) => p.endsWith('/messages')).length, 1);
      st.close();
    });

    test('status events update the job; cancel targets the active job', () async {
      final s = FakeCodingServer();
      final client = CodingClient(Uri.parse('https://h.ts.net'), client: s.client);
      final st = SessionState(client, 's1');
      await st.start();
      await st.send('go');
      expect(st.activeJob?.id, 'j1');
      s.push({
        'seq': 1,
        'type': 'status',
        'data': {'status': 'running', 'jobId': 'j1'},
        'ts': 't',
      });
      await pumpEventQueue();
      expect(st.activeJob?.status, 'running');
      expect(await st.cancel(), isNull);
      expect(s.paths.last, 'POST /api/jobs/j1/cancel');
      s.push({
        'seq': 2,
        'type': 'status',
        'data': {'status': 'cancelled', 'jobId': 'j1'},
        'ts': 't',
      });
      await pumpEventQueue();
      expect(st.activeJob, isNull);
      st.close();
    });

    test('terminal command creates a pending approval that must be decided explicitly', () async {
      final s = FakeCodingServer();
      final client = CodingClient(Uri.parse('https://h.ts.net'), client: s.client);
      final st = SessionState(client, 's1');
      await st.start();
      await st.loadTerminal();
      expect(st.terminalOutput, contains('README.md'));
      expect(await st.requestCommand('git status'), isNull);
      expect(st.pending.single.detail, 'git status');
      expect(s.paths.where((p) => p.startsWith('POST /api/approvals')), isEmpty, reason: 'no auto-approve');
      s.push({
        'seq': 1,
        'type': 'terminal',
        'data': {'text': 'On branch x\n'},
        'ts': 't',
      });
      await pumpEventQueue();
      expect(st.terminalOutput, endsWith('On branch x\n'));
      expect(await st.decide(st.pending.single, ApprovalDecision.once), isNull);
      expect(s.bodies['/api/approvals/ap1']!.single, {'decision': 'approve', 'session_id': 's1'});
      expect(st.pending, isEmpty);
      expect(st.grants, isEmpty, reason: 'approve once remembers nothing');
      st.close();
    });

    test('pause closes the live stream; resume resyncs', () async {
      final s = FakeCodingServer();
      final client = CodingClient(Uri.parse('https://h.ts.net'), client: s.client);
      final st = SessionState(client, 's1');
      await st.start();
      await pumpEventQueue();
      st.pause();
      expect(st.live, Live.paused);
      await pumpEventQueue();
      expect(s.streams.single.hasListener, isFalse, reason: 'connection released');
      st.resume();
      await pumpEventQueue();
      expect(st.live, Live.live);
      expect(s.streams.length, 2);
      st.close();
    });
  });
}
