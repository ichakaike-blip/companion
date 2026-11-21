import 'dart:async';

import 'package:companion/coding/client.dart';
import 'package:companion/coding/controller.dart';
import 'package:companion/coding/models.dart';
import 'package:companion/coding/session_screen.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:google_fonts/google_fonts.dart';

import 'coding_fake_server.dart';

Map<String, dynamic> rememberable(String id) => {
  'id': id,
  'session_id': 's1',
  'job_id': 'j1',
  'kind': 'execute',
  'title': 'Run npm test',
  'detail': r'$ npm test',
  'risk': 'medium',
  'status': 'pending',
  'scope': {'rememberable': true, 'label': 'Agent command exactly `npm test` in the session folder', 'reason': ''},
};

Map<String, dynamic> onceOnly(String id) => {
  'id': id,
  'session_id': 's1',
  'job_id': 'j1',
  'kind': 'execute',
  'title': 'Run git push origin main',
  'detail': r'$ git push origin main',
  'risk': 'high',
  'status': 'pending',
  'scope': {'rememberable': false, 'label': '', 'reason': 'irreversible, external or credential-touching commands can only be approved once'},
};

Future<void> settle(WidgetTester t) async {
  for (var i = 0; i < 6; i++) {
    await t.pump(const Duration(milliseconds: 50));
  }
}

CodingController controllerFor(FakeCodingServer s) => CodingController(
  clientFactory: (b) => CodingClient(b, client: s.client),
  loadEndpoint: () async => Uri.parse('https://dev-workstation.tail2a63a8.ts.net'),
  saveEndpoint: (_) async {},
);

void main() {
  setUpAll(() => GoogleFonts.config.allowRuntimeFetching = false);

  group('approval model and API', () {
    test('parses the server scope and decision', () {
      final a = Approval.fromJson({...rememberable('a1'), 'decision': null});
      expect(a.rememberable, isTrue);
      expect(a.scopeLabel, contains('`npm test`'));
      final b = Approval.fromJson(onceOnly('a2'));
      expect(b.rememberable, isFalse);
      expect(b.scopeReason, contains('only be approved once'));
      expect(Approval.fromJson({'id': 'old'}).rememberable, isFalse, reason: 'older servers: approve once only');
      expect(Approval.fromJson({...rememberable('a3'), 'status': 'approved', 'decision': 'grant'}).decision, 'grant');
    });

    test('always posts the decision with the session, then shows the remembered grant; revoke removes it', () async {
      final s = FakeCodingServer()..approvals.add(rememberable('a1'));
      final st = SessionState(CodingClient(Uri.parse('https://h.ts.net'), client: s.client), 's1');
      await st.start();
      expect(await st.decide(st.pending.single, ApprovalDecision.always), isNull);
      expect(s.bodies['/api/approvals/a1']!.single, {'decision': 'always', 'session_id': 's1'});
      expect(st.approvals['a1']!.decision, 'always');
      expect(st.grants.single.label, 'Agent command exactly `npm test` in the session folder');
      expect(await st.revoke(st.grants.single), isNull);
      expect(s.bodies['/api/grants/g1/revoke']!.single, {'session_id': 's1'});
      expect(st.grants, isEmpty);
      st.close();
    });

    test('a second decision while the first is in flight is not sent; approve-once-only cards refuse always locally', () async {
      final s = FakeCodingServer()..approvals.addAll([rememberable('a1'), onceOnly('a2')]);
      final st = SessionState(CodingClient(Uri.parse('https://h.ts.net'), client: s.client), 's1');
      await st.start();
      s.holdDecisions = Completer<void>();
      final first = st.decide(st.approvals['a1']!, ApprovalDecision.always);
      await pumpEventQueue();
      expect(st.deciding('a1'), isTrue);
      expect(await st.decide(st.approvals['a1']!, ApprovalDecision.always), isNull);
      s.holdDecisions!.complete();
      expect(await first, isNull);
      expect(s.paths.where((p) => p == 'POST /api/approvals/a1'), hasLength(1));
      expect(await st.decide(st.approvals['a2']!, ApprovalDecision.always), contains('only be approved once'));
      expect(s.paths.where((p) => p == 'POST /api/approvals/a2'), isEmpty);
      st.close();
    });

    test('grants events from the stream replace the list (e.g. revoked from the web)', () async {
      final s = FakeCodingServer();
      final st = SessionState(CodingClient(Uri.parse('https://h.ts.net'), client: s.client), 's1');
      await st.start();
      s.push({
        'seq': 1,
        'type': 'grants',
        'data': {
          'session_id': 's1',
          'grants': [
            {'id': 'g9', 'session_id': 's1', 'kind': 'edit', 'label': 'Agent edits to exactly a.ts', 'uses': 3},
          ],
        },
        'ts': 't',
      });
      await pumpEventQueue();
      expect(st.grants.single.uses, 3);
      s.push({
        'seq': 2,
        'type': 'grants',
        'data': {'session_id': 's1', 'grants': []},
        'ts': 't',
      });
      await pumpEventQueue();
      expect(st.grants, isEmpty);
      st.close();
    });
  });

  group('approval card and permissions pane', () {
    testWidgets('offers Approve once / Always approve for this session / Deny with the exact scope; double tap sends once', (t) async {
      final s = FakeCodingServer()..approvals.add(rememberable('a1'));
      final c = controllerFor(s);
      await c.start();
      final st = c.openSession('s1');
      await t.pumpWidget(
        MaterialApp(
          home: SessionScreen(state: st, controller: c),
        ),
      );
      await settle(t);
      expect(find.text('Approve once'), findsOneWidget);
      expect(find.text('Always approve for this session'), findsOneWidget);
      expect(find.text('Deny'), findsOneWidget);
      expect(find.textContaining('Always approve covers only: Agent command exactly `npm test` in the session folder, in this session'), findsOneWidget);
      expect(find.textContaining('the agent is still answered "allow once"'), findsOneWidget);
      s.holdDecisions = Completer<void>();
      await t.ensureVisible(find.text('Always approve for this session'));
      await t.pump();
      await t.tap(find.text('Always approve for this session'));
      await t.pump();
      await t.tap(find.text('Approve once'), warnIfMissed: false);
      await t.pump();
      s.holdDecisions!.complete();
      await settle(t);
      expect(s.paths.where((p) => p.startsWith('POST /api/approvals')), hasLength(1));
      expect(s.bodies['/api/approvals/a1']!.single, {'decision': 'always', 'session_id': 's1'});
      expect(st.approvals['a1']!.decision, 'always');

      await t.tap(find.bySemanticsLabel('Permissions and remembered approvals'));
      await settle(t);
      expect(find.text(PermissionMode.ask.explain), findsOneWidget);
      expect(find.text('Approve for me'), findsOneWidget, reason: 'mode can be switched here');
      expect(find.text('Agent command exactly `npm test` in the session folder'), findsOneWidget);
      await t.tap(find.text('Revoke'));
      await settle(t);
      expect(s.bodies['/api/grants/g1/revoke']!.single, {'session_id': 's1'});
      expect(find.text('Revoke'), findsNothing);
      expect(find.textContaining('None.'), findsOneWidget);
      expect(find.text(PermissionMode.edits.explain), findsNothing, reason: 'ask-mode session');
      await t.pumpWidget(const SizedBox());
      c.dispose();
      await t.pump(const Duration(seconds: 1));
    });

    testWidgets('a repeat action approved by a remembered grant shows as remembered, with no buttons', (t) async {
      final s = FakeCodingServer();
      s.events.add({
        'seq': 1,
        'type': 'approval',
        'data': {
          'approval': {...rememberable('a5'), 'status': 'approved', 'decision': 'grant'},
        },
        'ts': 't',
        'job_id': 'j1',
      });
      final c = controllerFor(s);
      await c.start();
      final st = c.openSession('s1');
      await t.pumpWidget(
        MaterialApp(
          home: SessionScreen(state: st, controller: c),
        ),
      );
      await settle(t);
      expect(find.text('Approved automatically by your remembered approval for this session.'), findsOneWidget);
      expect(find.text('remembered'), findsOneWidget);
      expect(find.text('Approve once'), findsNothing);
      expect(st.pending, isEmpty);
      await t.pumpWidget(const SizedBox());
      c.dispose();
      await t.pump(const Duration(seconds: 1));
    });

    testWidgets('high-risk cards show only Approve once and Deny, with the reason', (t) async {
      final s = FakeCodingServer()..approvals.add(onceOnly('a2'));
      final c = controllerFor(s);
      await c.start();
      final st = c.openSession('s1');
      await t.pumpWidget(
        MaterialApp(
          home: SessionScreen(state: st, controller: c),
        ),
      );
      await settle(t);
      expect(find.text('Always approve for this session'), findsNothing);
      expect(find.textContaining('Approve once only: irreversible'), findsOneWidget);
      await t.ensureVisible(find.text('Deny'));
      await t.pump();
      await t.tap(find.text('Deny'));
      await settle(t);
      expect(s.bodies['/api/approvals/a2']!.single, {'decision': 'deny', 'session_id': 's1'});
      expect(s.grants, isEmpty);
      await t.pumpWidget(const SizedBox());
      c.dispose();
      await t.pump(const Duration(seconds: 1));
    });

    testWidgets('terminal command: Always approve remembers that exact command', (t) async {
      final s = FakeCodingServer();
      final c = controllerFor(s);
      await c.start();
      final st = c.openSession('s1');
      await t.pumpWidget(
        MaterialApp(
          home: SessionScreen(state: st, controller: c),
        ),
      );
      await settle(t);
      await t.tap(find.textContaining('Terminal'));
      await settle(t);
      await t.enterText(find.byType(TextField), 'git status');
      await t.tap(find.text('Request run'));
      await settle(t);
      expect(find.textContaining('Terminal command exactly `git status`'), findsOneWidget);
      await t.ensureVisible(find.text('Always approve for this session'));
      await t.tap(find.text('Always approve for this session'));
      await settle(t);
      expect(s.bodies['/api/approvals/ap1']!.single, {'decision': 'always', 'session_id': 's1'});
      expect(st.grants.single.kind, 'terminal');
      await t.pumpWidget(const SizedBox());
      c.dispose();
      await t.pump(const Duration(seconds: 1));
    });
  });
}
